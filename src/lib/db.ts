import { PrismaClient } from '@/generated/prisma/client'
import { PrismaLibSql } from '@prisma/adapter-libsql'

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient }

function createPrismaClient() {
  const adapter = new PrismaLibSql({
    url: process.env.DATABASE_URL || 'file:./dev.db',
  })
  const client = new PrismaClient({ adapter })
  // WAL 模式 + busy_timeout：允许并发读写（多个 MCP Server 实例同时写 dev.db 不撞 SQLITE_BUSY）
  client.$executeRawUnsafe('PRAGMA journal_mode=WAL').catch(() => {})
  client.$executeRawUnsafe('PRAGMA busy_timeout=5000').catch(() => {})
  // 启用外键约束：SQLite 默认 OFF，不加这行 onDelete: Cascade 不生效
  client.$executeRawUnsafe('PRAGMA foreign_keys=ON').catch(() => {})
  return client
}

export const prisma = globalForPrisma.prisma || createPrismaClient()

// Unconditionally anchor PrismaClient on globalThis (matching all other cross-chunk
// singletons) so Next.js production route chunks share one SQLite connection pool.
globalForPrisma.prisma = prisma
