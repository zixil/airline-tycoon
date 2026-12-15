import * as echarts from 'echarts';
import type { ECharts, EChartsCoreOption } from 'echarts';
import { useEffect, useRef } from 'react';

export interface EChartPanelProps {
  readonly option: EChartsCoreOption;
  readonly heightPx?: number;
  readonly ariaLabel: string;
  readonly testId?: string;
}

export function EChartPanel({ option, heightPx = 240, ariaLabel, testId }: EChartPanelProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const instanceRef = useRef<ECharts | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof window === 'undefined') {
      return;
    }
    // Skip ECharts canvas init cleanly inside jsdom tests without canvas dimensions
    if (el.clientWidth === 0 && el.clientHeight === 0 && /jsdom/i.test(navigator.userAgent)) {
      return;
    }

    const chart = echarts.init(el, undefined, { renderer: 'canvas' });
    instanceRef.current = chart;
    chart.setOption(option, true);

    const observer =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            chart.resize();
          })
        : null;
    observer?.observe(el);

    return () => {
      observer?.disconnect();
      chart.dispose();
      instanceRef.current = null;
    };
    // Initialize chart once per mount; option updates handled in the effect below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    instanceRef.current?.setOption(option, true);
  }, [option]);

  return (
    <div
      ref={containerRef}
      role="img"
      aria-label={ariaLabel}
      data-testid={testId}
      className="w-full overflow-hidden rounded-[5px] border border-[var(--border-subtle)]/60 bg-[var(--bg-workspace)]"
      style={{ height: `${String(heightPx)}px` }}
    />
  );
}
