import { randomBytes } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { describe, it } from 'vitest'

import { pluginVersions, plugins } from '../../src/db/schema.js'
import { buildSearchFilter } from '../../src/domains/market/search.js'
import { useTestDatabase } from '../helpers/db.js'
import { createFactory } from '../helpers/factory.js'

const database = useTestDatabase()
const factory = () => createFactory(database.db)

describe('EXPLAIN probe 3', () => {
  it('probe', async () => {
    const mark = 'probemark123'
    const owner = await factory().publisher()
    const { plugin: marked } = await factory().publishedPlugin({
      ownerUserId: owner.id,
      name: `@corum-test/${mark}`,
      description: `bulk ${mark} 说明`,
    })

    const values = []
    for (let index = 0; index < 6000; index += 1) {
      values.push({
        ownerUserId: owner.id,
        name: `@corum-test/bulk-${index}-${randomBytes(3).toString('hex')}`,
        description: `bulk filler row ${index} lorem ipsum dolor sit amet`,
        status: 'active' as const,
      })
    }
    const inserted = await database.db
      .insert(plugins)
      .values(values)
      .returning({ id: plugins.id, name: plugins.name, description: plugins.description })
    await database.db.insert(pluginVersions).values(
      inserted.map((row) => ({
        pluginId: row.id,
        version: '1.0.0',
        tarballKey: `plugins/${row.id}/1.0.0/x-1.0.0.tgz`,
        tarballSha256: 'a'.repeat(64),
        tarballIntegrity: 'sha512-abc',
        tarballShasum: 'b'.repeat(40),
        sizeBytes: 10,
        manifest: {},
        auditStatus: 'approved' as const,
      })),
    )
    console.log('marked', marked.name)

    const filter = buildSearchFilter(database.db, { q: mark })
    const run = async (label: string, query: ReturnType<typeof sql>, seqoff = true) => {
      const plan = await database.db.transaction(async (tx) => {
        if (seqoff) await tx.execute(sql.raw('set local enable_seqscan = off'))
        const rows = await tx.execute<Record<string, string>>(query)
        return rows.map((row) => Object.values(row).join(' ')).join('\n')
      })
      console.log(`\n### ${label}\n${plan}`)
    }
    await run('production filter @6000 rows (seqscan off)', sql`explain (costs off) select plugins.id from plugins where ${filter}`)
    await run(
      'q predicate only @6000 (seqscan off)',
      sql`explain (costs off) select plugins.id from plugins where plugins.name::text ilike ${'%' + mark + '%'} or plugins.description ilike ${'%' + mark + '%'}`,
    )
  })
})