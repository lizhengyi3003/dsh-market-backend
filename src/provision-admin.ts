import {stdin, stdout} from 'node:process';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {z} from 'zod';
import {Database} from './database.js';
import {hashUserPassword} from './password.js';

const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const passwordSchema = z
  .string()
  .min(12)
  .max(128)
  .refine(value => Buffer.byteLength(value, 'utf8') <= 256)
  .refine(value => /\S/.test(value));

/** Creates or promotes the designated account only while no administrator exists. */
export async function provisionFirstAdmin(
  db: Database,
  emailInput: string,
  passwordInput: string,
): Promise<{id: string}> {
  const email = emailSchema.parse(emailInput);
  const password = passwordSchema.parse(passwordInput);
  const passwordHash = await hashUserPassword(password);

  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('user-role-management'))`;
    if ((await tx.user.count({where: {role: 'admin'}})) > 0)
      throw new Error('A site administrator already exists.');

    const existing = await tx.user.findUnique({where: {email}});
    const now = new Date();
    const user = existing
      ? await tx.user.update({
          where: {id: existing.id},
          data: {passwordHash, role: 'admin', lastLoginAt: now},
        })
      : await tx.user.create({
          data: {
            email,
            passwordHash,
            role: 'admin',
            verifiedAt: now,
            lastLoginAt: now,
          },
        });

    await tx.userSession.deleteMany({where: {userId: user.id}});
    await tx.adminSession.deleteMany({where: {userId: user.id}});
    await tx.auditLog.create({
      data: {
        action: 'admin.server.provision',
        target: user.id,
        outcome: 'success',
      },
    });
    return {id: user.id};
  });
}

function readSecret(prompt: string): Promise<string> {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function')
    return Promise.reject(
      new Error('Run this command from a trusted interactive server terminal.'),
    );

  return new Promise((resolvePromise, reject) => {
    let value = '';
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();

    const finish = (error?: Error) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
      if (error) reject(error);
      else resolvePromise(value);
    };

    const onData = (chunk: Buffer) => {
      for (const character of chunk.toString('utf8')) {
        if (character === '\u0003') {
          finish(new Error('Cancelled.'));
          return;
        }
        if (character === '\r' || character === '\n') {
          finish();
          return;
        }
        if (character === '\u007f' || character === '\b') {
          value = [...value].slice(0, -1).join('');
          continue;
        }
        value += character;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  const [email, ...extra] = process.argv.slice(2);
  if (!email || extra.length) {
    console.error('Usage: node dist/src/provision-admin.js <email>');
    process.exitCode = 64;
    return;
  }

  let db: Database | undefined;
  try {
    const password = await readSecret('New administrator password: ');
    const confirmation = await readSecret('Confirm password: ');
    if (password !== confirmation) throw new Error('Passwords do not match.');

    db = new Database();
    await db.$connect();
    await provisionFirstAdmin(db, email, password);
    console.log('Administrator provisioned successfully.');
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Provisioning failed.',
    );
    process.exitCode = 1;
  } finally {
    await db?.$disconnect();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  void main();
