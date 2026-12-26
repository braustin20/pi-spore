import { memo } from "react";
import { cn } from "../cn.js";

type Orb = [number, number, number];
type Form = { hub: Orb; satellites: Orb[]; trails: string };

const bloom: Form = {
  hub: [48, 50, 8],
  satellites: [
    [19, 22, 5.4],
    [74, 22, 4],
    [87, 56, 2.8],
    [69, 82, 3.5],
    [20, 81, 4.8],
  ],
  trails: `M19 22Q33 21 48 50T87 56M19 22Q32 60 48 50T74 22M20 81Q12 35 48 50T74 22
    M20 81Q53 78 48 50T69 82M87 56Q52 30 48 50T20 81M69 82Q61 55 48 50T19 22`,
};
const drift: Form = {
  hub: [52, 49, 6.6],
  satellites: [
    [73, 18, 5],
    [80, 37, 3.4],
    [70, 68, 2],
    [24, 83, 3.2],
    [18, 61, 2.6],
  ],
  trails: `M9 93C38 74 21 29 52 49S96 39 73 18Q71 7 87 6
    M8 62C37 85 37 33 52 49S90 40 73 18M13 88C69 77 13 44 52 49Q80 54 73 18
    M18 61C35 69 12 31 52 49S79 63 70 68M24 83Q41 57 52 49T73 18Q65 5 85 9`,
};
const veil: Form = {
  hub: [49, 52, 6.8],
  satellites: [
    [16, 42, 4],
    [53, 12, 2.8],
    [82, 33, 4.6],
    [81, 71, 3.5],
    [36, 79, 2.4],
  ],
  trails: `M15 67C6 28 77 4 86 39S45 96 15 67C7 36 24 31 53 12
    M16 42C22 14 81 24 86 39S36 88 15 67Q37 74 49 52T82 33
    M15 67Q50 102 81 71C99 48 33 15 16 42Q4 64 15 67Q31 75 49 52T88 28`,
};
const hues = [260, 174, 24, 211, 327, 93];

function seed(id: string) {
  let value = 2166136261;
  for (const char of id) value = Math.imul(value ^ char.charCodeAt(0), 16777619);
  return value >>> 0;
}

// Share decoded images across rows. Only the finite palette and silhouettes enter the SVG.
const images = new Map<string, string>();
function image(palette: number, shape: number, coordinator: boolean) {
  const key = `${palette}:${shape}:${coordinator}`;
  const cached = images.get(key);
  if (cached) return cached;
  const hue = hues[palette];
  const form = shape === 0 ? bloom : shape === 1 ? drift : veil;
  const [x, y] = form.hub;
  const orb = ([cx, cy, r]: Orb) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#orb)"/>`;
  const glow = ([cx, cy, r]: Orb) =>
    `<circle cx="${cx}" cy="${cy}" r="${r * 3.9}" fill="url(#glow)"/>`;
  const orbs = [form.hub, ...form.satellites];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
    <style>@media (prefers-color-scheme:light) {
      g,svg>path {stroke:hsl(${hue},90%,30%)}
      #glow stop,#orb stop:last-child {stop-color:hsl(${hue},90%,32%)}
    }</style>
    <defs>
      <radialGradient id="glow">
        <stop stop-color="hsl(${hue},95%,65%)"/><stop offset=".4" stop-opacity=".46" stop-color="hsl(${hue},92%,60%)"/>
        <stop offset="1" stop-opacity="0" stop-color="hsl(${hue},90%,47%)"/>
      </radialGradient>
      <radialGradient id="orb" cx="38%" cy="36%" r="70%">
        <stop offset=".22" stop-color="white"/><stop offset=".65" stop-color="hsl(${hue},100%,91%)"/>
        <stop offset="1" stop-color="hsl(${hue},100%,68%)"/>
      </radialGradient>
      <path id="trail" d="${form.trails}"/>
    </defs>
    ${orbs.map(glow).join("")}
    <g fill="none" stroke="hsl(${hue},88%,78%)">
      <use href="#trail" stroke-width="4" opacity=".14"/>
      <use href="#trail" opacity=".65"/>
      <use href="#trail" transform="rotate(6 50 50)" opacity=".32"/>
      ${coordinator ? `<circle cx="${x}" cy="${y}" r="16" stroke-width="3"/>` : ""}
    </g>
    <path d="M9 36h.1M30 18h.1M44 29h.1M65 9h.1M89 49h.1M27 53h.1M45 75h.1M57 88h.1M80 80h.1" stroke="hsl(${hue},100%,87%)" stroke-linecap="round" stroke-width="2.5"/>
    ${orbs.map(orb).join("")}
  </svg>`;
  const src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  images.set(key, src);
  return src;
}

type Identity = { projectId: string; className?: string } & (
  | { kind?: "project" }
  | { kind: "workspace" | "coordinator" | "lane"; id: string }
);

export const AgentSpore = memo(function AgentSpore(props: Identity) {
  const project = seed(props.projectId);
  const offset = props.kind === "lane" ? 2 : "id" in props ? 1 : 0;
  const shape = (project + offset) % 3;
  const palette = (project >>> 8) % hues.length;
  const rotation = (seed("id" in props ? props.id : props.projectId) % 21) - 10;
  return (
    <img
      alt=""
      aria-hidden="true"
      draggable={false}
      src={image(palette, shape, props.kind === "coordinator")}
      className={cn("size-10 shrink-0", props.className)}
      style={{ rotate: `${rotation}deg` }}
    />
  );
});
