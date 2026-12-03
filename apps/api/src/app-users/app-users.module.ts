import { Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { EventsModule } from '../events/events.module.js';
import { AppUsersController } from './app-users.controller.js';
import { AppUsersInternalController } from './app-users.internal.controller.js';
import { AppUsersService } from './app-users.service.js';

/** Sessions that expired or were revoked are kept a day, then deleted. */
const SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const SESSION_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

@Module({
  imports: [DatabaseModule, EventsModule],
  controllers: [AppUsersController, AppUsersInternalController],
  providers: [AppUsersService],
  exports: [AppUsersService],
})
export class AppUsersModule implements OnModuleInit, OnModuleDestroy {
  private pruneTimer?: ReturnType<typeof setInterval>;

  constructor(private readonly service: AppUsersService) {}

  onModuleInit(): void {
    this.pruneTimer = setInterval(() => {
      this.service.pruneSessions(new Date(Date.now() - SESSION_RETENTION_MS)).catch(() => {});
    }, SESSION_PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.pruneTimer) clearInterval(this.pruneTimer);
  }
}
