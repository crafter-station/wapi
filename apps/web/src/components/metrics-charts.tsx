"use client";

import { useEffect, useRef } from "react";
import * as echarts from "echarts/core";
import { BarChart, LineChart } from "echarts/charts";
import {
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import type { EChartsCoreOption } from "echarts/core";
import type { MessagePoint, RequestPoint } from "@/lib/metrics";

echarts.use([
  BarChart,
  LineChart,
  GridComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);

function readTheme() {
  const s = getComputedStyle(document.documentElement);
  const get = (v: string, fallback: string) => s.getPropertyValue(v).trim() || fallback;
  return {
    fg: get("--foreground", "#0a0a0a"),
    mutedFg: get("--muted-foreground", "#737373"),
    border: get("--border", "#e5e5e5"),
    card: get("--card", "#ffffff"),
    destructive: get("--destructive", "#e40014"),
    mono: get("--font-mono", "ui-monospace, monospace"),
  };
}

function EChartBox({
  buildOption,
  height = 240,
}: {
  buildOption: (theme: ReturnType<typeof readTheme>) => EChartsCoreOption;
  height?: number;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;

    const chart = echarts.init(el, undefined, { renderer: "canvas" });
    const apply = () => chart.setOption(buildOption(readTheme()), true);
    apply();

    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);

    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);

    return () => {
      mq.removeEventListener("change", apply);
      ro.disconnect();
      chart.dispose();
    };
  }, [buildOption]);

  return <div ref={ref} style={{ height }} className="w-full" />;
}

export function RequestsChart({ data }: { data: RequestPoint[] }) {
  const totalAll = data.reduce((a, d) => a + d.ok + d.err4xx + d.err5xx, 0);

  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="kicker">API requests over time</p>
        <p className="font-mono text-[0.78rem] text-[var(--muted-foreground)]">
          {totalAll.toLocaleString()} total
        </p>
      </div>
      <div className="mt-3">
        <EChartBox
          buildOption={(t) => ({
            animationDuration: 350,
            tooltip: {
              trigger: "axis",
              axisPointer: { type: "shadow" },
              backgroundColor: t.card,
              borderColor: t.border,
              textStyle: { color: t.fg, fontFamily: t.mono, fontSize: 12 },
            },
            legend: {
              top: 0,
              right: 0,
              icon: "roundRect",
              itemWidth: 10,
              itemHeight: 10,
              textStyle: { color: t.mutedFg, fontSize: 11 },
            },
            grid: { left: 36, right: 12, top: 32, bottom: 26 },
            xAxis: {
              type: "category",
              data: data.map((d) => d.label),
              axisLine: { lineStyle: { color: t.border } },
              axisTick: { show: false },
              axisLabel: { color: t.mutedFg, fontFamily: t.mono, fontSize: 11 },
            },
            yAxis: {
              type: "value",
              minInterval: 1,
              splitLine: { lineStyle: { color: t.border, type: "dashed" } },
              axisLabel: { color: t.mutedFg, fontFamily: t.mono, fontSize: 11 },
            },
            series: [
              {
                name: "2xx/3xx",
                type: "bar",
                stack: "req",
                barMaxWidth: 22,
                itemStyle: { color: t.fg, borderRadius: [2, 2, 0, 0] },
                data: data.map((d) => d.ok),
              },
              {
                name: "4xx",
                type: "bar",
                stack: "req",
                barMaxWidth: 22,
                itemStyle: { color: t.mutedFg, opacity: 0.65 },
                data: data.map((d) => d.err4xx),
              },
              {
                name: "5xx",
                type: "bar",
                stack: "req",
                barMaxWidth: 22,
                itemStyle: { color: t.destructive, borderRadius: [2, 2, 0, 0] },
                data: data.map((d) => d.err5xx),
              },
            ],
          })}
        />
      </div>
    </div>
  );
}

export function MessagesChart({ data }: { data: MessagePoint[] }) {
  const totalAll = data.reduce((a, d) => a + d.outbound + d.inbound + d.failed, 0);

  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="kicker">Messages over time</p>
        <p className="font-mono text-[0.78rem] text-[var(--muted-foreground)]">
          {totalAll.toLocaleString()} total
        </p>
      </div>
      <div className="mt-3">
        <EChartBox
          buildOption={(t) => ({
            animationDuration: 350,
            tooltip: {
              trigger: "axis",
              axisPointer: { type: "shadow" },
              backgroundColor: t.card,
              borderColor: t.border,
              textStyle: { color: t.fg, fontFamily: t.mono, fontSize: 12 },
            },
            legend: {
              top: 0,
              right: 0,
              icon: "roundRect",
              itemWidth: 10,
              itemHeight: 10,
              textStyle: { color: t.mutedFg, fontSize: 11 },
            },
            grid: { left: 36, right: 12, top: 32, bottom: 26 },
            xAxis: {
              type: "category",
              data: data.map((d) => d.label),
              axisLine: { lineStyle: { color: t.border } },
              axisTick: { show: false },
              axisLabel: { color: t.mutedFg, fontFamily: t.mono, fontSize: 11 },
            },
            yAxis: {
              type: "value",
              minInterval: 1,
              splitLine: { lineStyle: { color: t.border, type: "dashed" } },
              axisLabel: { color: t.mutedFg, fontFamily: t.mono, fontSize: 11 },
            },
            series: [
              {
                name: "Outbound",
                type: "bar",
                stack: "msg",
                barMaxWidth: 22,
                itemStyle: { color: t.fg, borderRadius: [2, 2, 0, 0] },
                data: data.map((d) => d.outbound),
              },
              {
                name: "Inbound",
                type: "bar",
                stack: "msg",
                barMaxWidth: 22,
                itemStyle: { color: t.mutedFg, opacity: 0.55 },
                data: data.map((d) => d.inbound),
              },
              {
                name: "Failed",
                type: "bar",
                stack: "msg",
                barMaxWidth: 22,
                itemStyle: { color: t.destructive, borderRadius: [2, 2, 0, 0] },
                data: data.map((d) => d.failed),
              },
            ],
          })}
        />
      </div>
    </div>
  );
}

export function LatencyChart({ data }: { data: RequestPoint[] }) {
  const peak = Math.max(0, ...data.map((d) => d.p95Ms));

  return (
    <div className="card p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="kicker">API latency (ms)</p>
        <p className="font-mono text-[0.78rem] text-[var(--muted-foreground)]">
          peak p95: {peak}ms
        </p>
      </div>
      <div className="mt-3">
        <EChartBox
          height={210}
          buildOption={(t) => ({
            animationDuration: 350,
            tooltip: {
              trigger: "axis",
              backgroundColor: t.card,
              borderColor: t.border,
              textStyle: { color: t.fg, fontFamily: t.mono, fontSize: 12 },
              valueFormatter: (v: unknown) => `${v ?? 0} ms`,
            },
            legend: {
              top: 0,
              right: 0,
              textStyle: { color: t.mutedFg, fontSize: 11 },
            },
            grid: { left: 44, right: 12, top: 32, bottom: 26 },
            xAxis: {
              type: "category",
              boundaryGap: false,
              data: data.map((d) => d.label),
              axisLine: { lineStyle: { color: t.border } },
              axisTick: { show: false },
              axisLabel: { color: t.mutedFg, fontFamily: t.mono, fontSize: 11 },
            },
            yAxis: {
              type: "value",
              splitLine: { lineStyle: { color: t.border, type: "dashed" } },
              axisLabel: {
                color: t.mutedFg,
                fontFamily: t.mono,
                fontSize: 11,
                formatter: "{value}ms",
              },
            },
            series: [
              {
                name: "p50",
                type: "line",
                smooth: 0.25,
                showSymbol: false,
                lineStyle: { color: t.fg, width: 2 },
                itemStyle: { color: t.fg },
                areaStyle: { color: t.fg, opacity: 0.06 },
                data: data.map((d) => d.p50Ms),
              },
              {
                name: "p95",
                type: "line",
                smooth: 0.25,
                showSymbol: false,
                lineStyle: { color: t.mutedFg, width: 1.75, type: "dashed" },
                itemStyle: { color: t.mutedFg },
                data: data.map((d) => d.p95Ms),
              },
            ],
          })}
        />
      </div>
    </div>
  );
}
