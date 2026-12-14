import assert from 'node:assert/strict'
import { parseDxf } from './src/lib/dxf.ts'
function calc(model,blocks=[]) {
 return parseDxf([0,'SECTION',2,'BLOCKS',...blocks,0,'ENDSEC',0,'SECTION',2,'ENTITIES',...model,0,'ENDSEC',0,'EOF'].join('\n'),'10_ST_part_1.dxf')
}
const line=[0,'LINE',10,1,20,2,11,4,21,2]
const block=[0,'BLOCK',2,'A',10,1,20,2,...line,0,'ENDBLK']
const ref=[0,'INSERT',2,'A',10,0,20,0,41,-2,50,90]
const nested=[...block,0,'BLOCK',2,'B',10,0,20,0,...ref,0,'ENDBLK']
const a=calc([0,'MINSERT',2,'B',10,5,20,6,70,2,44,10],nested)
assert.deepEqual([a.partLength,a.partWidth,a.cutLength,a.pierceCount],[10,6,12,2])
assert.equal(calc([...line,...line]).cutLength,3)
assert.equal(calc([0,'HATCH',91,1,92,2,72,0,73,1,93,3,10,0,20,0,10,3,20,0,10,3,20,4,97,0]).cutLength,12)
assert.throws(()=>calc(ref),/блока/)
assert.throws(()=>calc(ref,[0,'BLOCK',2,'A',10,0,20,0,...ref,0,'ENDBLK']),/Циклическая/)
const ellipse=calc(ref,[0,'BLOCK',2,'A',10,0,20,0,0,'CIRCLE',10,0,20,0,40,1,0,'ENDBLK'])
assert.deepEqual([ellipse.partLength,ellipse.partWidth,ellipse.cutLength],[2,4,9.69])
console.log('PASS')
