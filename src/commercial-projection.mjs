import { deny, sha256 } from './domain.mjs';
import { canonical } from './decision-authority.mjs';

// Only the fields needed to reconstruct commercial authority. Transient
// challenges, responses, raw purchase tokens and signed receipts stay out.
const tables = {
  installations: [['id'], ['id','fingerprint','public_jwk']],
  lineages: [['id'], ['id','current_ref','plan','state','commercial_expiry','source_revision','revision']],
  purchase_refs: [['ref'], ['ref','lineage_id','retired']],
  bindings: [['lineage_id','installation'], ['lineage_id','installation','issued','expiry','revision','active']],
  replacement_grants: [['id'], ['id','lineage_id']],
  events: [['id'], ['id','purchase_ref','result']],
  purchase_acknowledgements: [['purchase_ref'], ['purchase_ref','installation','request_key','attempt',
    'decision_at','hold_until','source_revision','state','plan','commercial_expiry','confirmed']],
  lab_configuration: [['name'], ['name','value']],
};

const capped = () => deny('COMMERCIAL_PROJECTION_LIMIT', 503, true);
const keyOf = (keys, row) => canonical(keys.map((key)=>row[key]));
export const projectionDigest = (value) => sha256(canonical(value));

export async function commercialProjection(client) {
  const query = Object.entries(tables).map(([name,[key,cols]]) =>
    "'" + name + "',COALESCE((SELECT jsonb_agg(to_jsonb(slice) ORDER BY " +
    key.map((part)=>'slice.'+part).join(',') + ") FROM (SELECT " + cols.join(',') +
    ' FROM lifeos_commercial.'+name+' ORDER BY '+key.join(',')+" LIMIT 5001) slice),'[]'::jsonb)");
  const {rows:[result]} = await client.query('SELECT jsonb_build_object('+query.join(',')+') AS snapshot');
  if (Object.values(result.snapshot).some((rows)=>rows.length>5000)) throw capped();
  return result.snapshot;
}

export function projectionChanges(before, after) {
  const result = [];
  for (const [table,[key]] of Object.entries(tables)) {
    const previous = new Map(before[table].map((row)=>[keyOf(key,row),canonical(row)]));
    const updates = after[table].filter((row)=> {
      const id = keyOf(key,row);
      const equal = previous.get(id) === canonical(row);
      previous.delete(id);
      return !equal;
    });
    if (previous.size) throw deny('COMMERCIAL_PROJECTION_DELETE_UNSUPPORTED',503,true);
    if (table==='bindings') updates.sort((left,right)=>left.active-right.active);
    for (const row of updates) result.push({table,row});
  }
  return result;
}

export async function applyProjectionChanges(client, changes) {
  for (const {table,row} of changes) {
    if (!Object.hasOwn(tables,table)) throw deny('COMMERCIAL_PROJECTION_INVALID',503);
    const [key,cols] = tables[table];
    if (Object.keys(row).length!==cols.length || cols.some((col)=>!Object.hasOwn(row,col))) {
      throw deny('COMMERCIAL_PROJECTION_INVALID',503);
    }
    const names = table==='bindings' ? [...cols,'receipt'] : cols;
    const values = cols.map((col)=>row[col]);
    if (table==='bindings') values.push('');
    const changes = names.filter((col)=>!key.includes(col)).map((name)=>name+'=excluded.'+name);
    await client.query('INSERT INTO lifeos_commercial.'+table+' ('+names.join(',')+') VALUES ('+
      names.map((_,index)=>'$'+(index+1)).join(',')+') ON CONFLICT ('+key.join(',')+') DO UPDATE SET '+
      changes.join(','),values);
  }
}
