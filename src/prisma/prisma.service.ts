import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { TRANSACTION_OPTIONS } from '../common/constants/prisma';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    // Default for every transaction that sets no options of its own. Prisma's
    // own default (2 s to get a connection, 5 s to run) is too short for a
    // remote database when a page fires many queries at once, such as the
    // admin dashboard.
    super({ transactionOptions: TRANSACTION_OPTIONS });
  }

  async onModuleInit() {
    await this.$connect();
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
