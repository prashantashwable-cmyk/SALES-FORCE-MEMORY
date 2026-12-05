import { useMemo, useRef, useState, type ReactNode } from 'react';

/**
 * Lightweight SVG charts following the AIEC data-viz rules:
 * one axis per chart, thin marks with 4px rounded data ends, 2px gaps, recessive grid,
 * hover tooltips on every mark, direct value labels where sparse, and a table view toggle.
 */

const niceMax = (v: number) => {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
};

function ChartFrame({ title, table, children, legend }: { title?: string; table: { head: string[]; rows: (string | number)[][] }; children: ReactNode; legend?: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  return (
    <div className="chart">
      <div className="row" style={{ marginBottom: 6 }}>
        {title && <h4 style={{ flex: 1 }}>{title}</h4>}
        <button className="btn ghost sm" style={{ marginLeft: "auto" }} title={asTable ? "Show as chart" : "Show the numbers as a table"} onClick={() => setAsTable((v) => !v)} aria-pressed={asTable}>{asTable ? 'Chart' : 'Table'}</button>
      </div>
      {legend}
      {asTable ? (
        <div className="table-wrap"><table className="t"><thead><tr>{table.head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
          <tbody>{table.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j} className={j > 0 ? 'num' : ''}>{c}</td>)}</tr>)}</tbody></table></div>
      ) : children}
    </div>
  );
}

/** Vertical columns, one series. */
export function ColumnChart({ data, format = String, title, height = 200, color = 'var(--s1)', labelEvery }: {
  data: { label: string; value: number; hint?: string }[]; format?: (n: number) => string; title?: string; height?: number; color?: string; labelEvery?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ x: number; y: number; d: (typeof data)[number] } | null>(null);
  const W = 640, H = height, padL = 52, padB = 26, padT = 18, padR = 8;
  const max = niceMax(Math.max(...data.map((d) => d.value), 0));
  const bw = (W - padL - padR) / Math.max(1, data.length);
  const barW = Math.max(4, Math.min(36, bw - 2 * 2 - bw * 0.3));
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / max);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
  const every = labelEvery ?? Math.ceil(data.length / 8);
  const nonZero = data.filter((d) => d.value > 0).length;
  return (
    <ChartFrame title={title} table={{ head: ['Period', 'Value'], rows: data.map((d) => [d.label, format(d.value)]) }}>
      <div ref={ref} style={{ position: 'relative' }}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title ?? 'Column chart'}>
          {ticks.map((t) => (
            <g key={t}>
              <line className="gridline" x1={padL} x2={W - padR} y1={y(t)} y2={y(t)} />
              <text className="tick" x={padL - 8} y={y(t) + 4} textAnchor="end">{format(t)}</text>
            </g>
          ))}
          <line className="baseline" x1={padL} x2={W - padR} y1={y(0)} y2={y(0)} />
          {data.map((d, i) => {
            const cx = padL + bw * i + bw / 2;
            const h = Math.max(0, y(0) - y(d.value));
            const r = Math.min(4, h / 2, barW / 2);
            return (
              <g key={d.label}>
                {h > 0 && <path d={`M${cx - barW / 2},${y(0)} V${y(d.value) + r} q0,-${r} ${r},-${r} H${cx + barW / 2 - r} q${r},0 ${r},${r} V${y(0)} Z`} fill={color} opacity={tip && tip.d !== d ? 0.55 : 1} />}
                {i % every === 0 && <text x={cx} y={H - 8} textAnchor="middle">{d.label}</text>}
                {nonZero <= 6 && d.value > 0 && <text x={cx} y={y(d.value) - 5} textAnchor="middle" style={{ fill: 'var(--text)', fontWeight: 600 }}>{format(d.value)}</text>}
                <rect className="hit" x={padL + bw * i} y={padT} width={bw} height={H - padT - padB}
                  onMouseMove={() => setTip({ x: (cx / W) * (ref.current?.clientWidth ?? W), y: (y(d.value) / H) * (ref.current?.clientHeight ?? H), d })}
                  onMouseLeave={() => setTip(null)} />
              </g>
            );
          })}
        </svg>
        {tip && <div className="chart-tip" style={{ left: tip.x, top: tip.y }}><b>{tip.d.label}</b><span className="sw" style={{ background: color }} />{format(tip.d.value)}{tip.d.hint && <div className="muted">{tip.d.hint}</div>}</div>}
      </div>
    </ChartFrame>
  );
}

/** Horizontal bars with direct value labels — for ranked categories. */
export function BarList({ data, format = String, title, color = 'var(--s1)', onClick, max: maxIn }: {
  data: { label: string; value: number; sub?: string; key?: string }[]; format?: (n: number) => string; title?: string; color?: string; onClick?: (d: any) => void; max?: number;
}) {
  const max = maxIn ?? Math.max(1, ...data.map((d) => d.value));
  return (
    <ChartFrame title={title} table={{ head: ['Category', 'Value'], rows: data.map((d) => [d.label, format(d.value)]) }}>
      {data.length === 0 ? <div className="muted small">No data for this period.</div> : (
        <div className="bar-list">
          {data.map((d) => (
            <div key={d.key ?? d.label} className="bl-row" title={`${d.label}: ${format(d.value)}${d.sub ? ` · ${d.sub}` : ''}`} style={{ cursor: onClick ? 'pointer' : undefined }} onClick={() => onClick?.(d)}>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.label}</span>
              <div className="bl-track"><div className="bl-fill" style={{ width: `${(100 * d.value) / max}%`, background: color }} /></div>
              <span className="num" style={{ minWidth: 56 }}>{format(d.value)}{d.sub && <span className="muted small"> {d.sub}</span>}</span>
            </div>
          ))}
        </div>
      )}
    </ChartFrame>
  );
}

/** Single-series line with crosshair tooltip. */
export function LineChart({ data, format = String, title, height = 200, color = 'var(--s1)' }: {
  data: { label: string; value: number }[]; format?: (n: number) => string; title?: string; height?: number; color?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const W = 640, H = height, padL = 52, padB = 26, padT = 14, padR = 12;
  const max = niceMax(Math.max(...data.map((d) => d.value), 0));
  const x = (i: number) => padL + ((W - padL - padR) * i) / Math.max(1, data.length - 1);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / max);
  const path = useMemo(() => data.map((d, i) => `${i ? 'L' : 'M'}${x(i)},${y(d.value)}`).join(' '), [data, max]); // eslint-disable-line react-hooks/exhaustive-deps
  const every = Math.ceil(data.length / 8);
  const last = data.length - 1;
  return (
    <ChartFrame title={title} table={{ head: ['Period', 'Value'], rows: data.map((d) => [d.label, format(d.value)]) }}>
      <div ref={ref} style={{ position: 'relative' }} onMouseLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={title ?? 'Line chart'}
          onMouseMove={(e) => {
            const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
            const px = ((e.clientX - r.left) / r.width) * W;
            setHover(Math.max(0, Math.min(last, Math.round(((px - padL) / (W - padL - padR)) * last))));
          }}>
          {[0, 0.5, 1].map((t) => (
            <g key={t}><line className="gridline" x1={padL} x2={W - padR} y1={y(t * max)} y2={y(t * max)} /><text className="tick" x={padL - 8} y={y(t * max) + 4} textAnchor="end">{format(t * max)}</text></g>
          ))}
          <line className="baseline" x1={padL} x2={W - padR} y1={y(0)} y2={y(0)} />
          <path d={path} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {data.map((d, i) => i % every === 0 && <text key={d.label} x={x(i)} y={H - 8} textAnchor="middle">{d.label}</text>)}
          {last >= 0 && <text x={x(last)} y={y(data[last].value) - 8} textAnchor="end" style={{ fill: 'var(--text)', fontWeight: 600 }}>{format(data[last].value)}</text>}
          {hover !== null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={padT} y2={y(0)} stroke="var(--axis)" strokeDasharray="3 3" />
              <circle cx={x(hover)} cy={y(data[hover].value)} r={4.5} fill={color} stroke="var(--surface)" strokeWidth={2} />
            </g>
          )}
        </svg>
        {hover !== null && (
          <div className="chart-tip" style={{ left: (x(hover) / W) * (ref.current?.clientWidth ?? W), top: (y(data[hover].value) / H) * (ref.current?.clientHeight ?? H) }}>
            <b>{data[hover].label}</b><span className="sw" style={{ background: color }} />{format(data[hover].value)}
          </div>
        )}
      </div>
    </ChartFrame>
  );
}

/** Stacked horizontal segments for part-to-whole status breakdowns (≤ 6 parts), with legend + labels. */
export function SegmentBar({ parts, format = String, title }: { parts: { label: string; value: number; color: string }[]; format?: (n: number) => string; title?: string }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  const visible = parts.filter((p) => p.value > 0);
  return (
    <ChartFrame title={title} table={{ head: ['Status', 'Count'], rows: parts.map((p) => [p.label, format(p.value)]) }}
      legend={<div className="legend">{visible.map((p) => <span key={p.label}><i style={{ background: p.color }} />{p.label} · {format(p.value)}</span>)}</div>}>
      {total === 0 ? <div className="muted small">Nothing to show.</div> : (
        <div style={{ display: 'flex', gap: 2, height: 16 }}>
          {visible.map((p, i) => (
            <div key={p.label} title={`${p.label}: ${format(p.value)}`} style={{ flex: p.value, background: p.color, borderRadius: i === 0 ? '4px 0 0 4px' : i === visible.length - 1 ? '0 4px 4px 0' : 0, minWidth: 4 }} />
          ))}
        </div>
      )}
    </ChartFrame>
  );
}
