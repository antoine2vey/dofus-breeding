import Database from 'better-sqlite3'

const db = new Database(process.env.DATABASE_FILE)
db.prepare("update live_command set state='pending' where state='sent'").run()
const counts = db.prepare('select state, count(*) n from live_command group by state').all()
console.log('queue:', counts)

const rows = db
  .prepare(
    `select c.kind, c.payload, m.name from live_command c
     left join mount m on m.game_uuid = json_extract(c.payload, '$.uuid')
     where c.state = 'pending' order by c.id limit 12`
  )
  .all()
for (const r of rows) {
  const p = JSON.parse(r.payload)
  console.log(
    `${r.kind} ${r.name ?? '?'} → enclos ${p.destination} (${String(p.uuid).slice(0, 8)})`
  )
}
const dests = db
  .prepare(
    `select json_extract(payload, '$.destination') d, count(*) n from live_command
     where state = 'pending' group by d order by d`
  )
  .all()
console.log('by destination:', dests)
