import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {PgBoss} from 'pg-boss';
import {config, safeError} from './config.js';

@Injectable()
export class Queue implements OnModuleInit, OnModuleDestroy {
  readonly boss = new PgBoss({
    connectionString: config.DATABASE_URL,
    schema: 'jobs',
    max: 3,
  });

  async onModuleInit(): Promise<void> {
    this.boss.on('error', error =>
      console.error('Background queue:', safeError(error)),
    );
    await this.boss.start();
    for (const name of ['sync', 'cache', 'agent']) {
      await this.boss.createQueue(name, {
        retryLimit: 2,
        retryDelay: 3,
        retryBackoff: true,
        expireInSeconds: 600,
      });
    }
  }

  async send(name: 'sync' | 'cache' | 'agent', id: string): Promise<void> {
    await this.boss.send(name, {id}, {singletonKey: id});
  }

  async onModuleDestroy(): Promise<void> {
    await this.boss.stop({graceful: true, timeout: 10000});
  }
}
