import DxfParser from 'dxf-parser'

export interface ImportedPart {
  id: string
  fileName: string
  thickness: number
  partLength: number
  partWidth: number
  partCount: number
  cutLength: number
  pierceCount: number
  preview?: { viewBox: string; path: string }
  warnings: string[]
}
type Point = { x: number; y: number; z?: number; bulge?: number }
type Entity = { majorAxisEndPoint?: Point; axisRatio?: number; controlPoints?: Point[]; knotValues?: number[]; degreeOfSplineCurve?: number; weights?: number[]; closed?: boolean; periodic?: boolean; type: string; vertices?: Point[]; center?: Point; radius?: number; startAngle?: number; endAngle?: number; shape?: boolean; inPaperSpace?: boolean; extrusionDirection?: Point }
type Edge = { a: Point; b: Point; length: number; bounds: Point[]; key: string; trace?: Point[] }
const TAU = Math.PI * 2
const norm = (a: number) => (a % TAU + TAU) % TAU
const pointKey = (p: Point) => `${Math.round(p.x*1e4)},${Math.round(p.y*1e4)}`
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)

export function parseDxf(text: string, fileName: string): ImportedPart {
  if (text.startsWith('AutoCAD Binary DXF')) throw new Error('Сохраните чертёж в текстовом формате DXF (ASCII).')
  const { units, entities, hasIgnored } = readDrawing(text)
  const scale = ({ 0: 1, 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000 } as Record<number, number>)[units]
  if (!scale) throw new Error('Неизвестные единицы чертежа. Сохраните DXF в миллиметрах.')
  const warnings: string[] = []
  if (!units) warnings.push('Единицы не заданы: приняты миллиметры. Проверьте габариты.')
  const tokens = fileName.replace(/\.dxf$/i, '').split('_')
  if (/^[гg]$/i.test(tokens.at(-1) ?? '')) tokens.pop()
  const thickness = Number(tokens[0]?.replace(',', '.'))
  const count = Number(tokens.at(-1))
  const validName = tokens.length >= 4
  if (!validName || !(thickness > 0)) warnings.push('Укажите толщину: имя должно быть Толщина_Материал_Название_Количество.dxf.')
  if (!validName || !Number.isInteger(count) || count < 1) warnings.push('Количество не распознано: принято 1, проверьте.')
  const edges: Edge[] = []
  const seen = new Set<string>()
  const add = (e: Edge) => { if (!seen.has(e.key)) { seen.add(e.key); edges.push(e) } }
  const line = (a: Point, b: Point) => {
    if (distance(a, b) < 1e-8) return
    add({ a, b, length: distance(a, b), bounds: [a, b], key: 'L' + [pointKey(a), pointKey(b)].sort().join(':') })
  }
  for (const [e,map] of entities) {
    const arc = (center: Point, radius: number, startAngle: number, sweep: number) => {
      if (sweep < 0) startAngle += sweep
      add(ellipseEdge({type:'ELLIPSE', center, majorAxisEndPoint:{x:radius,y:0}, axisRatio:1,
        startAngle, endAngle:startAngle + Math.abs(sweep)}, scale, map))
    }
    if (e.extrusionDirection && (e.extrusionDirection.x || e.extrusionDirection.y || e.extrusionDirection.z !== 1)) throw new Error('Нестандартная плоскость чертежа. Преобразуйте геометрию в плоскость XY.')
    if (e.type === 'LINE' || e.type === 'LWPOLYLINE' || e.type === 'POLYLINE') {
      const v = e.vertices ?? []
      if (v.some(p => p.z && Math.abs(p.z) > 1e-6)) throw new Error('Обнаружена 3D-геометрия. Нужен плоский DXF.')
      for (let i = 0; i < v.length - (e.shape ? 0 : 1); i++) {
        const a = v[i], b = v[(i + 1) % v.length], bulge = a.bulge ?? 0
        if (!bulge) line(map(a), map(b))
        else {
          const chord = distance(a, b)
          if (!chord) continue
          const offset = chord * (1 - bulge * bulge) / (4 * bulge)
          const c = { x: (a.x + b.x) / 2 - (b.y - a.y) / chord * offset, y: (a.y + b.y) / 2 + (b.x - a.x) / chord * offset }
          arc(c, distance(c, a), Math.atan2(a.y - c.y, a.x - c.x), 4 * Math.atan(bulge))
        }
      }
    } else if (e.type === 'ELLIPSE') {
      add(ellipseEdge(e, scale, map))
    } else if (e.type === 'SPLINE') {
      const points = sampleSpline({...e,controlPoints:e.controlPoints?.map(p => ({...p,...map(p)}))}, scale)
      const forward = points.map(pointKey).join(';'), reverse = [...points].reverse().map(pointKey).join(';')
      add({ a: points[0], b: points[points.length - 1], bounds: points, trace: points, length: points.slice(1).reduce((sum, point, i) => sum + distance(points[i], point), 0), key: 'S' + (forward < reverse ? forward : reverse) })
    } else if ((e.type === 'ARC' || e.type === 'CIRCLE') && e.center && e.radius) {
      arc(e.center, e.radius, e.startAngle ?? 0, e.type === 'CIRCLE' ? TAU : norm((e.endAngle ?? 0) - (e.startAngle ?? 0)))
    } else throw new Error(`Геометрия ${e.type} пока не поддерживается. Преобразуйте блоки/сплайны в линии и дуги в CAD.`)
  }
  if (hasIgnored()) warnings.push('Служебные элементы исключены из реза.')
  if (!edges.length) throw new Error('Не найдены линии, дуги или окружности для резки.')
  const graph = new Map<string, string[]>()
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, length = 0
  // Match endpoints in adjacent cells as well as within a cell.
  const cells = new Map<string,Point[]>()
  const tolerance = 0.0001 / scale
  const endpoint = (p:Point) => {
    const x = Math.floor(p.x/tolerance), y = Math.floor(p.y/tolerance)
    for (let dx=-1;dx<=1;dx++) for (let dy=-1;dy<=1;dy++) {
      const match = cells.get((x+dx)+','+(y+dy))?.find(q => distance(p,q) <= tolerance)
      if (match) return match.x+','+match.y
    }
    const key=x+','+y
    cells.set(key,[...(cells.get(key) ?? []),p])
    return p.x+','+p.y
  }
  for (const e of edges) {
    const a = endpoint(e.a), b = endpoint(e.b)
    graph.set(a, [...(graph.get(a) ?? []), b]); graph.set(b, [...(graph.get(b) ?? []), a])
    length += e.length
    for (const p of e.bounds) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y) }
  }
  let pierces = 0
  const visited = new Set<string>()
  for (const key of graph.keys()) {
    if (visited.has(key)) continue
    pierces++
    const stack = [key]
    while (stack.length) { const p = stack.pop()!; if (visited.has(p)) continue; visited.add(p); for (const next of graph.get(p) ?? []) if (!visited.has(next)) stack.push(next) }
  }
  if ([...graph.values()].some(v => v.length !== 2)) warnings.push('Есть открытые или разветвлённые контуры: число врезок предварительное, проверьте вручную.')
  const round = (n: number) => Math.round(n * scale * 100) / 100
  const values = [length, maxX - minX, maxY - minY]
  if (values.some(v => !Number.isFinite(v))) throw new Error('Повреждённая геометрия DXF.')
  const pad = Math.max(maxX-minX,maxY-minY)*0.05 || 1
  const preview = {
    viewBox: [minX-pad,-maxY-pad,maxX-minX+2*pad,maxY-minY+2*pad].join(' '),
    path: edges.map(e => 'M'+(e.trace ?? [e.a,e.b]).map(p => p.x+','+(-p.y)).join('L')).join('')
  }
  return { preview, id: crypto.randomUUID(), fileName, thickness: validName && thickness > 0 ? thickness : 0, partCount: validName && Number.isInteger(count) && count > 0 ? count : 1, partLength: round(maxX - minX), partWidth: round(maxY - minY), cutLength: round(length), pierceCount: pierces, warnings }
}



// Rational B-spline evaluation in homogeneous coordinates (de Boor).
function sampleSpline(e: Entity, scale: number): Point[] {
  const cp = e.controlPoints ?? [], knots = e.knotValues ?? [], p = e.degreeOfSplineCurve ?? 0
  const weights = e.weights?.length ? e.weights : cp.map(() => 1)
  if (p < 1 || p > 10 || cp.length <= p || knots.length !== cp.length + p + 1 || weights.length !== cp.length ||
      knots.some((v, i) => !Number.isFinite(v) || (i > 0 && v < knots[i - 1])) ||
      weights.some(w => !Number.isFinite(w) || w <= 0) || cp.some(v => !Number.isFinite(v.x) || !Number.isFinite(v.y) || Math.abs(v.z ?? 0) > 1e-6)) {
    throw new Error('SPLINE содержит некорректные узлы или контрольные точки. Сохраните DXF с контрольными точками сплайна.')
  }
  const evaluate = (u: number, span: number): Point => {
    const d = Array.from({ length: p + 1 }, (_, j) => {
      const i = span - p + j, w = weights[i]
      return [cp[i].x * w, cp[i].y * w, w]
    })
    for (let r = 1; r <= p; r++) for (let j = p; j >= r; j--) {
      const i = span - p + j, denominator = knots[i + p - r + 1] - knots[i]
      const alpha = denominator ? (u - knots[i]) / denominator : 0
      d[j] = d[j].map((v, k) => (1 - alpha) * d[j - 1][k] + alpha * v)
    }
    return { x: d[p][0] / d[p][2], y: d[p][1] / d[p][2] }
  }
  const points: Point[] = []
  const tolerance = 0.001 / scale
  function subdivide(a: number, b: number, pa: Point, pb: Point, span: number, depth: number) {
    const mid = (a + b) / 2, pm = evaluate(mid, span)
    const q1 = evaluate((a + mid) / 2, span), q3 = evaluate((mid + b) / 2, span)
    const length = distance(pa, q1) + distance(q1, pm) + distance(pm, q3) + distance(q3, pb)
    const deviation = Math.max(distance(q1, { x: pa.x * .75 + pb.x * .25, y: pa.y * .75 + pb.y * .25 }), distance(pm, { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 }), distance(q3, { x: pa.x * .25 + pb.x * .75, y: pa.y * .25 + pb.y * .75 }))
    if (deviation <= tolerance && length - distance(pa, pb) <= tolerance) { points.push(pb); return }
    if (depth >= 20 || points.length > 100000) throw new Error('Сплайн слишком сложный для точного расчёта в браузере.')
    subdivide(a, mid, pa, pm, span, depth + 1); subdivide(mid, b, pm, pb, span, depth + 1)
  }
  for (let span = p; span < cp.length; span++) {
    const a = knots[span], b = knots[span + 1]
    if (b <= a) continue
    const first = evaluate(a, span), last = evaluate(b, span)
    if (!points.length) points.push(first)
    else if (distance(points[points.length - 1], first) > tolerance) throw new Error('Сплайн содержит разрыв. Разделите его на отдельные контуры.')
    subdivide(a, b, first, last, span, 0)
  }
  if (points.length < 2) throw new Error('У сплайна нет ненулевого диапазона узлов.')
  if (e.closed || e.periodic) {
    if (distance(points[0], points[points.length - 1]) > tolerance * 2) throw new Error('Замкнутый сплайн имеет несовпадающие концы. Проверьте чертёж.')
    points[points.length - 1] = points[0]
  }
  return points
}


function ellipseEdge(e: Entity, scale: number, map: Transform): Edge {
  const c = e.center, axis = e.majorAxisEndPoint, ratio = e.axisRatio
  const start = e.startAngle ?? 0, end = e.endAngle ?? TAU
  if (!c || !axis || ratio === undefined || ![c.x, c.y, axis.x, axis.y, ratio, start, end].every(Number.isFinite) || ratio <= 0 || ratio > 1 || Math.abs(axis.z ?? 0) > 1e-6) {
    throw new Error('Некорректные параметры эллипса в DXF.')
  }
  const major = Math.hypot(axis.x, axis.y)
  if (!major) throw new Error('Нулевая ось эллипса в DXF.')
  const full = Math.abs(end - start) >= TAU - 1e-10
  const sweep = full ? TAU : norm(end - start)
  if (sweep < 1e-12) throw new Error('Эллиптическая дуга имеет нулевую длину.')
  // DXF majorAxisEndPoint is a vector relative to the centre.
  const center = map(c)
  const u = map({x:c.x+axis.x,y:c.y+axis.y})
  const v = map({x:c.x-axis.y*ratio,y:c.y+axis.x*ratio})
  const ux=u.x-center.x, uy=u.y-center.y, vx=v.x-center.x, vy=v.y-center.y
  const at = (t: number): Point => ({x:center.x+ux*Math.cos(t)+vx*Math.sin(t),y:center.y+uy*Math.cos(t)+vy*Math.sin(t)})
  const a = at(start), b = full ? a : at(start + sweep)
  const bounds = [a, b]
  const tx = Math.atan2(vx, ux), ty = Math.atan2(vy, uy)
  for (const t of [tx, tx + Math.PI, ty, ty + Math.PI]) {
    if (full || norm(t - start) <= sweep + 1e-10) bounds.push(at(t))
  }
  const speed = (t: number) => Math.hypot(vx*Math.cos(t)-ux*Math.sin(t), vy*Math.cos(t)-uy*Math.sin(t))
  const simpson = (a: number, b: number) => (b - a) / 6 * (speed(a) + 4 * speed((a + b) / 2) + speed(b))
  function integrate(a: number, b: number, whole: number, tolerance: number, depth: number): number {
    const m = (a + b) / 2, left = simpson(a, m), right = simpson(m, b), delta = left + right - whole
    if (Math.abs(delta) <= 15 * tolerance) return left + right + delta / 15
    if (depth >= 24) throw new Error('Не удалось точно вычислить длину эллипса.')
    return integrate(a, m, left, tolerance / 2, depth + 1) + integrate(m, b, right, tolerance / 2, depth + 1)
  }
  // Split initially to avoid aliasing full/half revolutions in quadrature.
  let length = 0
  for (let i = 0; i < 8; i++) {
    const lo = start + sweep * i / 8, hi = start + sweep * (i + 1) / 8
    length += integrate(lo, hi, simpson(lo, hi), 0.0001 / scale / 8, 0)
  }
  const signature = [ux*ux+vx*vx,uy*uy+vy*vy,ux*uy+vx*vy].map(n => Math.round(n*1e5))
  const key = 'E'+pointKey(center)+':'+signature.join(',')+':'+(full ? 'full' : [pointKey(a),pointKey(b)].sort().join(':')+':'+pointKey(at(start+sweep/2)))
  const n = Math.max(4,Math.ceil(sweep*24))
  return {a,b,bounds,length,key,trace:Array.from({length:n+1},(_,i)=>at(start+sweep*i/n))}
}

type Group = [number, string]
type RecordDXF = Group[]
type Transform = (p: Point) => Point
type Insert = Entity & {
  name: string; position: Point; rotation?: number; xScale?: number; yScale?: number
  columnCount?: number; rowCount?: number; columnSpacing?: number; rowSpacing?: number
}

function readDrawing(text: string) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  const model: RecordDXF[] = []
  const blocks = new Map<string, { base: Point; records: RecordDXF[]; external: boolean }>()
  let target = model, section = '', units = 0
  const get = (record: RecordDXF, code: number) => record.find(g => g[0] === code)?.[1]
  for (let i = 0; i + 1 < lines.length;) {
    const record: RecordDXF = []
    do {
      record.push([Number(lines[i]), lines[i + 1].trim()])
      i += 2
    } while (i + 1 < lines.length && Number(lines[i]) !== 0)
    const type = record[0][1]
    if (record[0][0] === 999) continue
    if (type === 'SECTION') {
      section = get(record, 2) ?? ''
      if (section === 'HEADER') {
        const index = record.findIndex(([c,v]) => c === 9 && v === '$INSUNITS')
        if (index >= 0) units = Number(record[index + 1]?.[1])
      }
    } else if (type === 'ENDSEC') section = ''
    else if (section === 'ENTITIES') model.push(record)
    else if (section === 'BLOCKS') {
      if (type === 'BLOCK') {
        target = []
        const name = (get(record, 2) ?? '').toUpperCase()
        blocks.set(name, { base: { x: Number(get(record,10) ?? 0), y: Number(get(record,20) ?? 0) },
          records: target, external: !!(Number(get(record,70)) & 12) })
      } else if (type !== 'ENDBLK') target.push(record)
    }
  }

  let ignoredEntities = false
  const cache = new Map<RecordDXF[], Entity[]>()
  function parse(records: RecordDXF[]) {
    const existing = cache.get(records)
    if (existing) return existing
    const entities: Entity[] = []
    const raw: string[] = ['0','SECTION','2','ENTITIES']
    const weights: number[][] = []
    const ignored = new Set(['TEXT','MTEXT','DIMENSION','POINT','VIEWPORT','ATTDEF','ATTRIB','LEADER','MULTILEADER','TOLERANCE','XLINE','RAY'])
    const supported = new Set(['INSERT','LINE','LWPOLYLINE','POLYLINE','VERTEX','SEQEND','ARC','CIRCLE','ELLIPSE','SPLINE'])
    let skipVertices = false
    for (const record of records) {
      const type = record[0][1] === 'MINSERT' ? 'INSERT' : record[0][1]
      if (type !== 'VERTEX' && type !== 'SEQEND') skipVertices = false
      if (skipVertices || get(record,67) === '1' || get(record,60) === '1') {
        if (type === 'POLYLINE') skipVertices = true
        continue
      }
      if (ignored.has(type)) { ignoredEntities = true; continue }
      if (record.some(([c,v]) => ((c === 210 || c === 220) && Number(v) !== 0) || (c === 230 && Number(v) !== 1))) throw new Error('Нужен чертёж в плоскости XY.')
      if (type === 'HATCH') { entities.push(...hatchEdges(record)); continue }
      if (type === 'REGION') throw new Error('REGION содержит данные ACIS. Экспортируйте границы области в полилинии.')
      if (!supported.has(type)) throw new Error('Неподдерживаемая геометрия DXF: ' + type)
      if (type === 'SPLINE') weights.push(record.filter(g => g[0] === 41).map(g => Number(g[1])))
      raw.push('0', type)
      for (const [c,v] of record.slice(1)) raw.push(String(c),v)
    }
    if (raw.length > 4) {
      raw.push('0','ENDSEC','0','EOF')
      let index = 0
      for (const e of (new DxfParser().parseSync(raw.join('\n'))?.entities ?? []) as unknown as Entity[]) {
        if (e.type === 'SPLINE') e.weights = weights[index++]
        entities.push(e)
      }
    }
    cache.set(records,entities)
    return entities
  }

  let budget = 200000
  function* walk(records: RecordDXF[], map: Transform, path: string[]): Generator<[Entity, Transform]> {
    for (const e of parse(records)) {
      if (--budget < 0) throw new Error('Слишком много объектов DXF.')
      budget -= (e.vertices?.length ?? 0) + (e.controlPoints?.length ?? 0)
      if (budget < 0) throw new Error('Слишком много вершин DXF.')
      if (e.type !== 'INSERT') { yield [e,map]; continue }
      const ins = e as Insert
      const name = ins.name?.toUpperCase()
      const block = blocks.get(name)
      if (!block || block.external) throw new Error('Нет встроенной геометрии блока ' + name)
      if (path.includes(name) || path.length >= 32) throw new Error('Циклическая или слишком глубокая вложенность блоков.')
      const angle = (ins.rotation ?? 0) * Math.PI / 180
      const cos = Math.cos(angle), sin = Math.sin(angle)
      const sx = ins.xScale ?? 1, sy = ins.yScale ?? 1
      const rows = ins.rowCount ?? 1, cols = ins.columnCount ?? 1
      if (!sx || !sy || !ins.position || !Number.isSafeInteger(rows) || !Number.isSafeInteger(cols) || rows < 1 || cols < 1 || rows * cols > budget) throw new Error('Некорректный масштаб или размер массива INSERT.')
      budget -= rows * cols
      for (let r = 0; r < rows; r++) for (let col = 0; col < cols; col++) {
        const apply = (p: Point) => {
          const x = (p.x - block.base.x) * sx + col * (ins.columnSpacing ?? 0)
          const y = (p.y - block.base.y) * sy + r * (ins.rowSpacing ?? 0)
          return map({x: ins.position.x + cos*x - sin*y, y: ins.position.y + sin*x + cos*y})
        }
        yield* walk(block.records, apply, [...path,name])
      }
    }
  }
  return { units, hasIgnored: () => ignoredEntities, entities: walk(model, p => p, []) }
}

// Read boundary loops only. Pattern strokes are never cut paths.
function hatchEdges(record: RecordDXF): Entity[] {
  let i = record.findIndex(g => g[0] === 91)
  const read = (code: number) => {
    if (record[i]?.[0] !== code || !Number.isFinite(Number(record[i][1]))) throw new Error('Повреждённая граница HATCH.')
    return Number(record[i++][1])
  }
  const point = (code: number) => ({x: read(code), y: read(code+10)})
  const out: Entity[] = []
  const loops = read(91)
  if (loops < 1) throw new Error('Нет границ HATCH.')
  for (let loop = 0; loop < loops; loop++) {
    const flags = read(92)
    if (flags & 2) {
      read(72)
      const shape = !!read(73), count = read(93)
      const vertices: Point[] = []
      for (let j = 0; j < count; j++) vertices.push({...point(10), bulge: record[i]?.[0] === 42 ? read(42) : 0})
      out.push({type:'LWPOLYLINE', vertices, shape})
    } else {
      const count = read(93)
      for (let j = 0; j < count; j++) {
        const kind = read(72)
        if (kind === 1) out.push({type:'LINE', vertices:[point(10),point(11)]})
        else if (kind === 2 || kind === 3) {
          const center = point(10)
          const axis = kind === 3 ? point(11) : {x:read(40), y:0}
          const ratio = kind === 3 ? read(40) : 1
          const param = (deg: number) => {
            const t = deg * Math.PI / 180
            return Math.atan2(Math.sin(t),ratio*Math.cos(t))
          }
          const from = read(50), to = read(51)
          read(73) // DXF stores the CCW locus even for reversed traversal.
          const startAngle = param(from)
          const endAngle = startAngle + (Math.abs(to-from) >= 359.999999 ? TAU : norm(param(to)-startAngle))
          out.push({type:'ELLIPSE',center,majorAxisEndPoint:axis,axisRatio:ratio,startAngle,endAngle})
        } else if (kind === 4) {
          const degreeOfSplineCurve = read(94), rational = read(73)
          read(74)
          const knots = read(95), countCP = read(96)
          const knotValues = [], controlPoints = [], weights = []
          for (let k=0;k<knots;k++) knotValues.push(read(40))
          for (let k=0;k<countCP;k++) {
            controlPoints.push(point(10))
            if (rational) weights.push(read(42))
          }
          if (record[i]?.[0] === 97 && record[i+1]?.[0] !== 330 && (record[i+1]?.[0] === 11 || record[i+1]?.[0] === 97 || record[i+1]?.[0] === 12)) {
            const fits = read(97)
            for (let k=0;k<fits;k++) point(11)
            if (record[i]?.[0] === 12) point(12)
            if (record[i]?.[0] === 13) point(13)
          }
          out.push({type:'SPLINE',degreeOfSplineCurve,knotValues,controlPoints,weights})
        } else throw new Error('Неизвестный тип границы HATCH.')
      }
    }
    if (record[i]?.[0] === 97) {
      const refs = read(97)
      for (let j=0;j<refs;j++) {
        if (record[i++]?.[0] !== 330) throw new Error('Ошибка ссылки HATCH.')
      }
    }
  }
  return out
}
