import {read} from './storage.mjs';

export function readLedgerHistoryPage(db,account,after,migratedOnly=false,limit=20){
  // Version and points come from one query, so a concurrent retroactive
  // edit cannot pair an old revision with newly invalidated history.
  return read(db,`WITH owner AS (SELECT id,generation,revision FROM gt_accounts WHERE id=?),
    migrated AS (
      SELECT json_extract(p.payload,'$.value.date') date,json_extract(p.payload,'$.value') payload
      FROM owner a JOIN gt_parts p ON p.generation=a.generation AND p.kind='legacy-snapshot'
      WHERE json_extract(p.payload,'$.value.date')>?
    ), page AS (
      SELECT d.date,d.payload,d.status FROM owner a JOIN gt_daily d ON d.account=a.id
      WHERE NOT ? AND d.date>?
      UNION ALL
      SELECT m.date,m.payload,'legacy' FROM migrated m
      WHERE ? OR NOT EXISTS(SELECT 1 FROM gt_daily d WHERE d.account=? AND d.date=m.date)
      ORDER BY date LIMIT ?
    ) SELECT json_object('revision',a.revision,'next',COALESCE((SELECT max(date) FROM page),?),
      'points',json((SELECT json_group_array(json_set(payload,'$.status',status)) FROM page))) payload FROM owner a`,
  account,after,+migratedOnly,after,+migratedOnly,account,limit,after);
}
