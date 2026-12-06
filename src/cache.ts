import {createHash, timingSafeEqual} from 'node:crypto';
import {createReadStream, createWriteStream} from 'node:fs';
import {
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {z} from 'zod';
import {Database} from './database.js';
import {Queue} from './queue.js';
import {config, dataDir, safeError} from './config.js';
import {fetchUpstream, readBounded} from './http.js';
import {fingerprint} from './market.js';

/** Accepts only a registry-provided SRI digest, never a locally invented expected hash. */
export async function verifyIntegrity(
  path: string,
  expected: string,
): Promise<string> {
  const match = expected
    .split(/\s+/)
    .map(x => /^(sha512|sha384|sha256)-([A-Za-z0-9+/=]+)$/.exec(x))
    .find(Boolean);
  if (!match) throw new Error('安装文件缺少支持的上游完整性哈希。');
  const hash = createHash(match[1]!);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const actual = hash.digest();
  const wanted = Buffer.from(match[2]!, 'base64');
  if (actual.length !== wanted.length || !timingSafeEqual(actual, wanted))
    throw new Error('安装文件哈希与上游记录不符。');
  return `${match[1]}-${actual.toString('base64')}`;
}

export function resumeDecision(
  status: number,
  range: string | null,
  offset: number,
): 'append' | 'restart' {
  if (!offset) return 'restart';
  return status === 206 && range?.startsWith(`bytes ${offset}-`)
    ? 'append'
    : 'restart';
}

@Injectable()
export class CacheService {
  constructor(
    @Inject(Database) readonly db: Database,
    @Inject(Queue) private readonly queue: Queue,
  ) {}

  path(id: string, partial = false): string {
    // File names come only from canonical artifact IDs, never request paths.
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
      throw new NotFoundException('缓存标识无效。');
    return join(
      dataDir,
      'artifacts',
      `${id.toLowerCase()}${partial ? '.part' : '.tgz'}`,
    );
  }

  async request(versionId: string, actorId: string | null = null) {
    z.uuid().parse(versionId);
    const version = await this.db.pluginVersion.findFirst({
      where: {id: versionId, active: true},
      include: {plugin: true},
    });
    if (!version || (version.installSource as {type?: string}).type !== 'npm')
      throw new ConflictException('当前仅缓存目录中的真实 npm 安装包。');
    const artifact = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${versionId}))`;
      let row = await tx.cachedArtifact.upsert({
        where: {versionId},
        create: {versionId},
        update: {},
      });
      if (row.status === 'failed')
        row = await tx.cachedArtifact.update({
          where: {id: row.id},
          data: {status: 'queued', error: null},
        });
      return row;
    });
    if (artifact.status === 'ready') return {...artifact, cacheHit: true};
    await this.queue.send('cache', artifact.id);
    await this.db.auditLog.create({
      data: {actorId, action: 'cache.request', target: artifact.id},
    });
    return {...artifact, cacheHit: false};
  }

  async process(id: string): Promise<void> {
    const claimed = await this.db.cachedArtifact.updateMany({
      where: {id, status: 'queued'},
      data: {status: 'downloading', heartbeatAt: new Date()},
    });
    if (!claimed.count) return;
    const artifact = await this.db.cachedArtifact.findUniqueOrThrow({
      where: {id},
      include: {version: {include: {plugin: true}}},
    });
    await mkdir(join(dataDir, 'artifacts'), {recursive: true});
    let expected = artifact.expectedHash || artifact.version.integrity;
    let url = artifact.upstreamUrl || artifact.version.tarballUrl;
    try {
      if (!expected || !url) {
        const source = artifact.version.installSource as {registry?: string};
        const registry = source.registry || 'https://registry.npmjs.org';
        const response = await fetchUpstream(
          `${registry}/${encodeURIComponent(artifact.version.plugin.packageName)}/${encodeURIComponent(artifact.version.version)}`,
        );
        const manifest = JSON.parse(
          (await readBounded(response, 4 * 1024 * 1024)).toString(),
        ) as {dist: {integrity?: string; tarball?: string}};
        expected = manifest.dist?.integrity || null;
        url = manifest.dist?.tarball || null;
      }
      if (!expected || !url)
        throw new Error('上游未提供可验证的 npm tarball 和完整性哈希。');
      let offset = await stat(this.path(id, true))
        .then(s => s.size)
        .catch(() => 0);
      const headers: Record<string, string> =
        offset && artifact.etag
          ? {Range: `bytes=${offset}-`, 'If-Range': artifact.etag}
          : {};
      if (offset && !artifact.etag) offset = 0;
      let response = await fetchUpstream(url, headers);
      let decision = resumeDecision(
        response.status,
        response.headers.get('content-range'),
        offset,
      );
      if (response.status === 206 && decision !== 'append') {
        await response.body?.cancel();
        response = await fetchUpstream(url);
        decision = 'restart';
      }
      const etag = response.headers.get('etag');
      if (decision === 'append' && artifact.etag !== etag) {
        await response.body?.cancel();
        response = await fetchUpstream(url);
        decision = 'restart';
      }
      const initialOffset = decision === 'append' ? offset : 0;
      const expectedLength =
        Number(response.headers.get('content-length') || 0) + initialOffset;
      if (expectedLength > 64 * 1024 * 1024)
        throw new Error('安装文件超过 64 MiB 上限。');
      await this.db.cachedArtifact.update({
        where: {id},
        data: {
          expectedHash: expected,
          upstreamUrl: url,
          etag: response.headers.get('etag'),
          downloaded: BigInt(initialOffset),
          ...(decision === 'append'
            ? {resumeCount: {increment: 1}}
            : offset
              ? {fallbackCount: {increment: 1}}
              : {}),
        },
      });
      if (!response.body) throw new Error('上游未返回安装文件。');
      let received = initialOffset;
      let lastHeartbeat = Date.now();
      const progress = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          received += chunk.length;
          if (received > 64 * 1024 * 1024) {
            callback(new Error('安装文件超过 64 MiB 上限。'));
            return;
          }
          if (Date.now() - lastHeartbeat > 1000) {
            lastHeartbeat = Date.now();
            void this.db.cachedArtifact
              .update({
                where: {id},
                data: {downloaded: BigInt(received), heartbeatAt: new Date()},
              })
              .catch(() => {});
          }
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(
          response.body as Parameters<typeof Readable.fromWeb>[0],
        ),
        progress,
        createWriteStream(this.path(id, true), {
          flags: decision === 'append' ? 'a' : 'w',
        }),
      );
      if (expectedLength && received !== expectedLength)
        throw new Error('安装文件传输长度不完整。');
      const actual = await verifyIntegrity(this.path(id, true), expected);
      await this.evict(received, id);
      await rename(this.path(id, true), this.path(id));
      await this.db.cachedArtifact.update({
        where: {id},
        data: {
          status: 'ready',
          actualHash: actual,
          downloaded: BigInt(received),
          size: BigInt(received),
          error: null,
          heartbeatAt: new Date(),
        },
      });
    } catch (error) {
      const message = safeError(error);
      if (message.includes('哈希'))
        await unlink(this.path(id, true)).catch(() => {});
      const downloaded = await stat(this.path(id, true))
        .then(x => x.size)
        .catch(() => 0);
      await this.db.cachedArtifact.update({
        where: {id},
        data: {
          status: 'failed',
          error: message,
          downloaded: BigInt(downloaded),
        },
      });
    }
  }

  async list() {
    const items = await this.db.cachedArtifact.findMany({
      include: {
        version: {
          include: {
            plugin: {select: {id: true, title: true, packageName: true}},
          },
        },
      },
      orderBy: {updatedAt: 'desc'},
      take: 100,
    });
    const total = await this.db.cachedArtifact.aggregate({_sum: {size: true}});
    return {
      items,
      usedBytes: total._sum.size || 0n,
      maxBytes: config.CACHE_MAX_BYTES,
    };
  }

  async candidates(keyword: string) {
    const query = z.string().trim().min(1).max(120).parse(keyword);
    const versions = await this.db.pluginVersion.findMany({
      where: {
        active: true,
        plugin: {
          active: true,
          OR: [
            {title: {contains: query, mode: 'insensitive'}},
            {packageName: {contains: query, mode: 'insensitive'}},
          ],
        },
        installSource: {path: ['type'], equals: 'npm'},
      },
      orderBy: [{publishedAt: 'desc'}, {version: 'desc'}],
      take: 50,
      select: {
        id: true,
        version: true,
        plugin: {select: {id: true, title: true, packageName: true}},
      },
    });
    return {items: versions};
  }

  async remove(id: string, actorId: string | null = null): Promise<void> {
    const artifactId = z.uuid().parse(id).toLowerCase();
    const row = await this.db.cachedArtifact.findUnique({
      where: {id: artifactId},
    });
    if (!row) throw new NotFoundException('缓存不存在。');
    if (
      row.status === 'downloading' ||
      row.status === 'queued' ||
      row.lastAccessedAt.getTime() > Date.now() - 60000
    )
      throw new ConflictException('缓存正在下载或最近仍在使用，请稍后清理。');
    await this.db.cachedArtifact.delete({where: {id: artifactId}});
    await Promise.all([
      unlink(this.path(row.id)).catch(() => {}),
      unlink(this.path(row.id, true)).catch(() => {}),
    ]);
    await this.db.auditLog.create({
      data: {actorId, action: 'cache.remove', target: artifactId},
    });
  }

  async evict(incoming: number, exclude: string): Promise<void> {
    const rows = await this.db.cachedArtifact.findMany({
      where: {status: 'ready', id: {not: exclude}},
      orderBy: {lastAccessedAt: 'asc'},
    });
    let used = rows.reduce((sum, row) => sum + Number(row.size), 0);
    for (const row of rows) {
      if (used + incoming <= config.CACHE_MAX_BYTES) break;
      if (row.lastAccessedAt.getTime() > Date.now() - 60000) continue;
      await this.remove(row.id);
      used -= Number(row.size);
    }
    if (used + incoming > config.CACHE_MAX_BYTES)
      throw new Error('缓存容量不足，正在使用的文件不会被清理。');
  }

  async registryMetadata(name: string) {
    const known = await this.db.plugin.findFirst({
      where: {packageName: name, active: true},
      include: {versions: {where: {active: true}, include: {artifact: true}}},
    });
    if (!known) throw new NotFoundException('该包不在本地目录中。');
    await mkdir(join(dataDir, 'registry'), {recursive: true});
    const localPath = join(dataDir, 'registry', `${fingerprint(name)}.json`);
    let raw: Buffer;
    try {
      raw = await readBounded(
        await fetchUpstream(
          `https://registry.npmjs.org/${encodeURIComponent(name)}`,
        ),
      );
      await writeFile(localPath, raw);
    } catch {
      raw = await readFile(localPath).catch(() => {
        throw new NotFoundException(
          '上游不可用，且尚未保存该包的 registry 元数据。',
        );
      });
    }
    const doc = JSON.parse(raw.toString()) as {
      versions: Record<string, {dist: {tarball: string}}>;
    };
    for (const version of known.versions) {
      if (version.artifact?.status === 'ready' && doc.versions[version.version])
        doc.versions[version.version]!.dist.tarball =
          `${config.PUBLIC_URL}/npm/tarballs/${version.artifact.id}.tgz`;
    }
    return doc;
  }

  async file(id: string) {
    const artifactId = z.uuid().parse(id).toLowerCase();
    const row = await this.db.cachedArtifact.findUnique({
      where: {id: artifactId},
    });
    if (row?.status !== 'ready')
      throw new NotFoundException('已校验的缓存文件不存在。');
    await this.db.cachedArtifact.update({
      where: {id: artifactId},
      data: {hits: {increment: 1}, lastAccessedAt: new Date()},
    });
    return {
      path: this.path(row.id),
      size: Number(row.size),
      integrity: row.actualHash,
    };
  }
}
