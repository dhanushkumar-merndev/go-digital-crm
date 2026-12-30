'use client';

import * as echarts from 'echarts';
import { useEffect, useRef } from 'react';
import { CANVAS_ZOOM_CHANGED_EVENT, readCanvasZoom } from '@/lib/layout/viewport-scale';
import type { ChartKind } from '@/lib/domain';
import { formatCompactCurrency } from '@/lib/format';

/** `color` paints one bar on its own (e.g. ageing bands green → red); other charts ignore it. */
type Datum = { name: string; value: number; secondary?: number; color?: string };
type SeriesNames = [string, string?];
type FunnelMode = 'proportional' | 'staged';
/** `inside`: names on the bands. `side`: funnel on the left, names and counts in a column on the right. */
type FunnelLabels = 'inside' | 'side';
/** Extra series for bar/line charts that compare more than two measures. */
export type ChartSeries = { name: string; values: number[] };
type ExtraOptions = {
  series?: ChartSeries[];
  stacked?: boolean;
  funnelStages?: number;
  funnelLabels?: FunnelLabels;
  colors?: string[];
  gradients?: Array<[string, string]>;
  legendPosition?: 'top' | 'bottom';
  hideLegend?: boolean;
  tooltipTotals?: number[];
  secondaryAxis?: boolean;
  horizontal?: boolean;
  sparkline?: boolean;
  money?: boolean;
};

const palette = [
  '#2563eb',
  '#14b8a6',
  '#f59e0b',
  '#8b5cf6',
  '#ef4444',
  '#0ea5e9',
  '#22c55e',
  '#ec4899',
  '#64748b',
  '#a16207',
  '#4f46e5',
];

/**
 * `scale` is the canvas zoom. The chart draws in physical pixels (see EChart
 * below), so every size in here is multiplied by it to stay the same size as
 * the page around it -- otherwise a 12px axis label would out-size 12px body
 * text by the inverse of the zoom.
 */
function optionFor(
  kind: ChartKind,
  data: Datum[],
  seriesNames?: SeriesNames,
  funnelMode: FunnelMode = 'proportional',
  scale = 1,
  extra: ExtraOptions = {},
): echarts.EChartsCoreOption {
  // A bar chart lying down: names read straight across, first row on top.
  if (kind === 'bar' && extra.horizontal) {
    const base = optionFor(kind, data, seriesNames, funnelMode, scale, {
      ...extra,
      horizontal: false,
    }) as Record<string, never> & { series: Array<Record<string, unknown>> };
    const names = base.xAxis as Record<string, unknown>;
    const size = 4 * scale;
    return {
      ...base,
      grid: {
        left: 8 * scale,
        right: (extra.money ? 56 : 40) * scale,
        top: base.series.length > 1 ? 30 * scale : 6 * scale,
        bottom: 4 * scale,
        containLabel: true,
      },
      legend: base.series.length > 1 ? base.legend : { show: false },
      xAxis: { ...(base.yAxis as Record<string, unknown>), splitNumber: 4 },
      yAxis: {
        ...names,
        inverse: true,
        axisLabel: {
          color: '#475467',
          fontSize: 12 * scale,
          width: 180 * scale,
          overflow: 'truncate',
        },
      },
      series: base.series.map((item, index) => ({
        ...item,
        barMaxWidth: 16 * scale,
        itemStyle: extra.stacked ? undefined : { borderRadius: [0, size, size, 0] },
        // The value sits at the end of the bar, so the picture needs no table beside it.
        label:
          extra.stacked || index > 0
            ? undefined
            : {
                show: true,
                position: 'right',
                color: '#101828',
                fontSize: 11 * scale,
                fontWeight: 600,
                formatter: (item: { value: number }) =>
                  extra.money
                    ? formatCompactCurrency(Number(item.value))
                    : Number(item.value).toLocaleString('en-IN'),
              },
      })),
    };
  }
  // The small trend in a number card: the shape only, no axes, legend or tooltip.
  if (extra.sparkline) {
    const color = extra.colors?.[0] ?? '#2563eb';
    const bottom = Math.min(0, ...data.map((item) => item.value));
    return {
      animation: false,
      grid: { left: 0, right: 0, top: 2 * scale, bottom: 1 * scale },
      xAxis: { type: 'category', show: false, boundaryGap: false, data: data.map((d) => d.name) },
      yAxis: { type: 'value', show: false, min: bottom },
      series: [
        {
          type: 'line',
          silent: true,
          symbol: 'none',
          smooth: 0.3,
          smoothMonotone: 'x',
          lineStyle: { color, width: 1.75 * scale },
          areaStyle: { color: `${color}1f` },
          data: data.map((item) => item.value),
        },
      ],
    };
  }
  const funnelStages = extra.funnelStages ?? 5;
  const text = '#667085';
  const px = (value: number) => value * scale;
  const grid = { left: px(42), right: px(20), top: px(20), bottom: px(32) };
  const textStyle = { fontSize: px(12) };
  // Past five slices a bottom legend wraps into the ring; list them beside it instead.
  const sideLegend = kind === 'donut' && data.length > 5;
  if (kind === 'donut')
    return {
      textStyle,
      tooltip: {
        trigger: 'item',
        textStyle,
        ...(extra.money
          ? { valueFormatter: (value: unknown) => formatCompactCurrency(Number(value ?? 0)) }
          : {}),
      },
      legend: extra.hideLegend
        ? { show: false }
        : sideLegend
          ? {
              type: 'scroll' as const,
              orient: 'vertical' as const,
              right: 0,
              top: 'middle',
              itemGap: px(8),
              textStyle: { color: text, ...textStyle },
            }
          : { bottom: 0, textStyle: { color: text, ...textStyle } },
      color:
        extra.colors ??
        (data.length > 5 ? palette : ['#2563eb', '#0ea5e9', '#14b8a6', '#f59e0b', '#ef4444']),
      series: [
        {
          type: 'pie',
          radius: extra.hideLegend ? ['60%', '84%'] : sideLegend ? ['48%', '70%'] : ['52%', '72%'],
          center: extra.hideLegend ? ['50%', '50%'] : sideLegend ? ['30%', '50%'] : ['50%', '43%'],
          label: { show: false },
          data,
        },
      ],
    };
  if (kind === 'funnel') {
    const side = funnelMode === 'staged' && extra.funnelLabels === 'side';
    // A gradient band reads lighter on the left and deepens to the right, with a
    // soft glow in its own colour instead of a grey drop shadow.
    const bandStyle = (index: number) => {
      const pair = extra.gradients?.[index];
      if (!pair) return {};
      return {
        itemStyle: {
          color: new echarts.graphic.LinearGradient(0, 0, 1, 0, [
            { offset: 0, color: pair[0] },
            { offset: 1, color: pair[1] },
          ]),
          shadowBlur: px(10),
          shadowOffsetY: px(3),
          shadowColor: `${pair[1]}40`,
        },
      };
    };
    const funnelData =
      funnelMode === 'staged'
        ? data.slice(0, funnelStages).map((item, index, items) => ({
            // A long name puts its count on a second line, so a narrow band never
            // splits the number itself ("10," / "433").
            name: side
              ? item.name
              : `${item.name}${item.name.length > 10 ? '\n' : ' '}${Number(item.value).toLocaleString('en-IN')}`,
            value: items.length - index,
            count: item.value,
            ...bandStyle(index),
          }))
        : data.slice(0, funnelStages).map((item, index) => ({ ...item, ...bandStyle(index) }));
    const stagedTooltip = (params: { name: string; data: { count?: number } }) =>
      side ? `${params.name}: ${params.data.count ?? 0}` : params.name;
    return {
      textStyle,
      tooltip: {
        trigger: 'item',
        textStyle,
        formatter: funnelMode === 'staged' ? stagedTooltip : undefined,
      },
      color:
        extra.colors ??
        (funnelMode === 'staged'
          ? ['#1769e8', '#58a4e8', '#18b8bd', '#8b5de7', '#55c58a', '#f2a33a', '#e5679a']
          : ['#1d4ed8', '#2563eb', '#3b82f6', '#60a5fa', '#93c5fd']),
      series: [
        {
          type: 'funnel',
          top: px(4),
          bottom: px(4),
          left: '2%',
          width: side ? '66%' : '96%',
          min: funnelMode === 'staged' ? 1 : undefined,
          max: funnelMode === 'staged' ? Math.max(funnelData.length, 1) : undefined,
          minSize: funnelMode === 'staged' ? '46%' : '28%',
          maxSize: '100%',
          sort: funnelMode === 'staged' ? 'none' : 'descending',
          funnelAlign: 'center',
          gap: px(extra.gradients ? 4 : 2),
          label: side
            ? {
                position: 'right',
                formatter: (params: { name: string; data: { count?: number } }) =>
                  `{name|${params.name}}{count|${(params.data.count ?? 0).toLocaleString('en-IN')}}`,
                rich: {
                  name: { color: text, fontSize: px(12), width: px(110) },
                  count: { color: '#101828', fontSize: px(13), fontWeight: 600 },
                },
              }
            : {
                // Inside the band: ECharts puts funnel labels outside by default,
                // where white text on the card was invisible. A long name on the
                // narrow last band wraps onto a second line inside the band (size set
                // in labelLayout), and only past that is it cut with an ellipsis, so
                // white text never spills past the band onto the white card.
                position: 'inside',
                color: '#fff',
                overflow: 'break',
                lineOverflow: 'truncate',
                ellipsis: '…',
                lineHeight: px(13),
                fontSize: px(11),
                fontWeight: 500,
                formatter:
                  funnelMode === 'staged'
                    ? '{b}'
                    : (params: { name: string; value: number }) =>
                        `${params.name}  ${Number(params.value).toLocaleString('en-IN')}`,
              },
          // Every label starts at the same x, so the names and counts read as one column.
          labelLayout: side
            ? { x: '71%', align: 'left' }
            : // A band is a trapezoid: its box is as wide as its top edge, the label
              // sits half way down, so keep it inside the narrower middle.
              ({ rect }: { rect: { width: number; height: number } }) => ({
                width: Math.max(rect.width * 0.68 - px(8), 0),
                height: Math.max(rect.height - px(4), 0),
              }),
          labelLine: { show: false },
          itemStyle: { borderColor: '#fff', borderWidth: extra.gradients ? 0 : px(1) },
          emphasis: { label: { fontSize: side ? undefined : px(11) } },
          data: funnelData,
        },
      ],
    };
  }
  // A few named bars (showrooms, sources, models) all get a label: ECharts
  // otherwise drops every other one that would overlap. Long date axes keep its thinning.
  const categoryLabels =
    kind === 'bar' && data.length > 1 && data.length <= 6
      ? data.length >= 4 && data.some((item) => item.name.length > 9)
        ? {
            label: { interval: 0, rotate: 28, width: px(92), overflow: 'truncate' as const },
            bottom: 68,
          }
        : { label: { interval: 0, width: px(120), overflow: 'break' as const }, bottom: 44 }
      : kind === 'bar' && data.length > 6 && data.length <= 12
        ? {
            label: { interval: 0, rotate: 35, width: px(125), overflow: 'truncate' as const },
            bottom: 78,
          }
        : { label: {}, bottom: 32 };
  const plotted = extra.series?.length
    ? extra.series.flatMap((series) => series.values)
    : data.flatMap((item) => [item.value, item.secondary]);
  const allIntegers = plotted.every(
    (value) => value === undefined || value === null || Number.isInteger(Number(value)),
  );
  const anyNegative = plotted.some((value) => Number(value) < 0);
  const common = {
    textStyle,
    tooltip: {
      trigger: 'axis',
      confine: true,
      textStyle,
      ...(extra.money
        ? { valueFormatter: (value: unknown) => formatCompactCurrency(Number(value ?? 0)) }
        : {}),
      ...(extra.tooltipTotals
        ? {
            formatter: (params: echarts.TooltipComponentFormatterCallbackParams) => {
              const items = Array.isArray(params) ? params : [params];
              const index = items[0]?.dataIndex;
              if (index === undefined) return '';
              const heading = echarts.format.encodeHTML(data[index]?.name ?? '');
              const lines = items.map(
                (item) =>
                  `<div>${typeof item.marker === 'string' ? item.marker : ''}${echarts.format.encodeHTML(item.seriesName ?? '')}<span style="float:right;margin-left:20px;font-weight:600">${Number(item.value ?? 0).toLocaleString('en-IN')}</span></div>`,
              );
              return `<div style="margin-bottom:6px">${heading}</div>${lines.join('')}<div style="border-top:1px solid #e5e7eb;margin-top:6px;padding-top:6px;font-weight:600">Total<span style="float:right;margin-left:20px">${(extra.tooltipTotals?.[index] ?? 0).toLocaleString('en-IN')}</span></div>`;
            },
          }
        : {}),
    },
    grid:
      extra.legendPosition === 'bottom'
        ? { ...grid, left: px(12), top: px(16), bottom: px(52), containLabel: true }
        : { ...grid, top: px(38), bottom: px(categoryLabels.bottom) },
    legend:
      extra.legendPosition === 'bottom'
        ? {
            type: 'scroll',
            bottom: 0,
            left: 'center',
            width: '92%',
            itemWidth: px(12),
            itemHeight: px(10),
            textStyle: { color: text, ...textStyle },
          }
        : {
            top: 0,
            right: px(4),
            itemWidth: px(12),
            itemHeight: px(10),
            itemGap: px(14),
            textStyle: { color: text, ...textStyle },
          },
    xAxis: {
      type: 'category' as const,
      data: data.map((item) => item.name),
      axisLine: { lineStyle: { color: '#e5e7eb' } },
      axisTick: { show: false },
      axisLabel: { color: text, ...textStyle, ...categoryLabels.label },
    },
    yAxis: {
      type: 'value' as const,
      // Counts never go negative and never come in fractions, so a single
      // spike reads as 0 to 1, not 0, 0.2, 0.4 with the line dipping below 0.
      min: anyNegative ? undefined : 0,
      minInterval: allIntegers ? 1 : undefined,
      splitLine: { lineStyle: { color: '#eef1f5' } },
      axisLabel: { color: text, ...textStyle, formatter: axisValue },
    },
  };
  if ((kind === 'bar' || kind === 'line') && extra.series?.length)
    return {
      ...common,
      color: extra.colors ?? palette,
      series: extra.series.map((series) => ({
        name: series.name,
        type: kind,
        stack: extra.stacked ? 'total' : undefined,
        // Monotone smoothing never overshoots the data, so a jump from 0 to 1
        // does not dip below the axis or bulge above the peak first.
        smooth: kind === 'line' ? 0.3 : undefined,
        smoothMonotone: kind === 'line' ? ('x' as const) : undefined,
        symbolSize: kind === 'line' ? px(6) : undefined,
        barMaxWidth: kind === 'bar' ? px(extra.stacked ? 34 : 18) : undefined,
        itemStyle:
          kind === 'bar' && !extra.stacked ? { borderRadius: [px(4), px(4), 0, 0] } : undefined,
        data: series.values,
      })),
    };
  // Two different measures (₹ and a count): the second is a line on its own right-hand scale, so
  // neither flattens the other.
  if (kind === 'bar' && extra.secondaryAxis)
    return {
      ...common,
      color: ['#2563eb', '#f59e0b'],
      yAxis: [
        common.yAxis,
        {
          type: 'value' as const,
          min: 0,
          minInterval: 1,
          position: 'right' as const,
          splitLine: { show: false },
          axisLabel: { color: text, ...textStyle, formatter: axisValue },
        },
      ],
      series: [
        {
          name: seriesNames?.[0] ?? 'Actual',
          type: 'bar',
          barMaxWidth: px(22),
          itemStyle: { borderRadius: [px(4), px(4), 0, 0] },
          data: data.map((item) => item.value),
        },
        {
          name: seriesNames?.[1] ?? 'Second',
          type: 'line',
          yAxisIndex: 1,
          // With `money` only the bars are rupees; the line stays a count.
          tooltip: {
            valueFormatter: (value: unknown) => Number(value ?? 0).toLocaleString('en-IN'),
          },
          symbolSize: px(8),
          data: data.map((item) => item.secondary ?? 0),
        },
      ],
    };
  if (kind === 'bar')
    return {
      ...common,
      color: extra.colors ?? ['#2563eb', '#bfdbfe'],
      series: [
        {
          name: seriesNames?.[0] ?? 'Actual',
          type: 'bar',
          barMaxWidth: px(22),
          itemStyle: { borderRadius: [px(4), px(4), 0, 0] },
          data: data.map((item) =>
            item.color ? { value: item.value, itemStyle: { color: item.color } } : item.value,
          ),
        },
        ...(data.some((item) => item.secondary !== undefined)
          ? [
              {
                name: seriesNames?.[1] ?? 'Target',
                type: 'bar' as const,
                barMaxWidth: px(22),
                itemStyle: { borderRadius: [px(4), px(4), 0, 0] },
                data: data.map((item) => item.secondary),
              },
            ]
          : []),
      ],
    };
  return {
    ...common,
    color: extra.colors ?? ['#2563eb', '#14b8a6'],
    series: [
      {
        name: seriesNames?.[0] ?? 'Current',
        type: 'line',
        smooth: 0.3,
        smoothMonotone: 'x' as const,
        symbolSize: px(7),
        areaStyle: { color: 'rgba(37,99,235,.08)' },
        data: data.map((item) => item.value),
      },
      {
        name: seriesNames?.[1] ?? 'Previous',
        type: 'line',
        smooth: 0.3,
        smoothMonotone: 'x' as const,
        symbolSize: px(6),
        data: data.map((item) => item.secondary),
      },
    ],
  };
}

/** Rupee-sized axis values read as 1.8 Cr / 45 L rather than 180,000,000; counts are untouched. */
function axisValue(value: number) {
  const size = Math.abs(value);
  if (size >= 1e7) return `${Number((value / 1e7).toFixed(2))} Cr`;
  if (size >= 1e5) return `${Number((value / 1e5).toFixed(2))} L`;
  return value.toLocaleString('en-IN');
}

export function EChart({
  kind,
  data,
  className = 'h-72',
  seriesNames,
  funnelMode = 'proportional',
  series,
  stacked,
  funnelStages,
  funnelLabels,
  colors,
  gradients,
  legendPosition,
  hideLegend,
  tooltipTotals,
  secondaryAxis,
  horizontal,
  sparkline,
  money,
  onHoverIndex,
  onSelectIndex,
}: {
  kind: ChartKind;
  data: Datum[];
  className?: string;
  seriesNames?: SeriesNames;
  funnelMode?: FunnelMode;
  /** Bar/line only: replaces value/secondary with any number of named series over `data` names. */
  series?: ChartSeries[];
  stacked?: boolean;
  /** Funnel only: how many stages to draw (default 5). */
  funnelStages?: number;
  /** Staged funnel only: where the stage names and counts go (default inside the bands). */
  funnelLabels?: FunnelLabels;
  /** Bar/line with `series`: one colour per series. Donut and funnel: one colour per slice or band, in data order. */
  colors?: string[];
  /** Funnel only: a [light, deep] pair per band, in data order; drawn left to right. */
  gradients?: Array<[string, string]>;
  /** Cartesian charts only; defaults to the existing top legend. */
  legendPosition?: 'top' | 'bottom';
  /** Hides the built-in ECharts legend when the parent renders its own summary beside the chart. */
  hideLegend?: boolean;
  /** Authoritative totals by category, independent of which legend series are visible. */
  tooltipTotals?: number[];
  /** Bar only: draw `secondary` as a line on a right-hand axis (two different units). */
  secondaryAxis?: boolean;
  /** Bar only: names down the side, bars to the right, values at their ends. */
  horizontal?: boolean;
  /** Line only: a bare trend for a number card. */
  sparkline?: boolean;
  /** Values are rupees: labels and tooltips read ₹2.1 Cr. */
  money?: boolean;
  /** Pressing a bar, slice or point opens what is behind it. */
  onSelectIndex?: (index: number) => void;
  /** Category under the axis pointer; null when the pointer leaves the plot. */
  onHoverIndex?: (index: number | null) => void;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const hoverCallback = useRef(onHoverIndex);
  useEffect(() => {
    hoverCallback.current = onHoverIndex;
  }, [onHoverIndex]);
  const selectCallback = useRef(onSelectIndex);
  useEffect(() => {
    selectCallback.current = onSelectIndex;
  }, [onSelectIndex]);
  useEffect(() => {
    const frame = frameRef.current;
    const canvas = canvasRef.current;
    if (!frame || !canvas) return;
    let chart: echarts.ECharts | undefined;
    let renderedScale = Number.NaN;

    /**
     * ECharts converts the pointer from `getBoundingClientRect` -- physical
     * pixels -- into its own coordinate space without accounting for CSS zoom,
     * so under the fixed canvas it read every hover short by the zoom factor:
     * hovering 27 Aug reported 25 Aug, and the tooltip drifted further from the
     * cursor the further right you moved.
     *
     * Undoing the zoom on the chart and sizing it in physical pixels makes
     * those two spaces the same one again. The frame around it keeps the
     * layout size, so the chart still occupies exactly the space it did.
     */
    const render = () => {
      const zoom = readCanvasZoom();
      const width = frame.clientWidth;
      const height = frame.clientHeight;
      if (!width || !height) return;
      canvas.style.zoom = zoom === 1 ? '' : String(1 / zoom);
      canvas.style.width = `${Math.round(width * zoom)}px`;
      canvas.style.height = `${Math.round(height * zoom)}px`;
      if (!chart) {
        chart = echarts.init(canvas, undefined, { renderer: 'svg' });
        chart.on('updateAxisPointer', (raw: unknown) => {
          const event = raw as { axesInfo?: Array<{ axisDim: string; value: number }> };
          const index = event.axesInfo?.find((axis) => axis.axisDim === 'x')?.value;
          hoverCallback.current?.(
            index !== undefined && Number.isInteger(index) && index >= 0 && index < data.length
              ? index
              : null,
          );
        });
        chart.on('click', (event) => {
          if (typeof event.dataIndex === 'number') selectCallback.current?.(event.dataIndex);
        });
        chart.on('hideTip', () => hoverCallback.current?.(null));
        chart.getZr().on('globalout', () => hoverCallback.current?.(null));
      }
      if (renderedScale !== zoom) {
        chart.setOption(
          optionFor(kind, data, seriesNames, funnelMode, zoom, {
            series,
            stacked,
            funnelStages,
            funnelLabels,
            colors,
            gradients,
            legendPosition,
            hideLegend,
            tooltipTotals,
            secondaryAxis,
            horizontal,
            sparkline,
            money,
          }),
          true,
        );
        renderedScale = zoom;
      }
      chart.resize();
    };

    render();
    const observer = new ResizeObserver(render);
    observer.observe(frame);
    // A zoom change moves no layout box, so the observer alone would miss it.
    window.addEventListener(CANVAS_ZOOM_CHANGED_EVENT, render);
    return () => {
      hoverCallback.current?.(null);
      observer.disconnect();
      window.removeEventListener(CANVAS_ZOOM_CHANGED_EVENT, render);
      chart?.dispose();
    };
  }, [
    funnelMode,
    kind,
    data,
    seriesNames,
    series,
    stacked,
    funnelStages,
    funnelLabels,
    colors,
    gradients,
    legendPosition,
    hideLegend,
    tooltipTotals,
    secondaryAxis,
    horizontal,
    sparkline,
    money,
  ]);
  return (
    <div ref={frameRef} className={className} role="img" aria-label={`${kind} chart`}>
      <div ref={canvasRef} />
    </div>
  );
}
