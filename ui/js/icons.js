// Hand-drawn line icons in the spirit of SF Symbols (24x24 grid, 1.6 stroke).
const S = (body, fill = false) =>
  `<svg viewBox="0 0 24 24" fill="${fill ? "currentColor" : "none"}" stroke="${fill ? "none" : "currentColor"}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;

export const ICONS = {
  // Shared with Pear Mail
  folder: S('<path d="M3.5 7.2V17.6a1.9 1.9 0 0 0 1.9 1.9h13.2a1.9 1.9 0 0 0 1.9-1.9V9.4a1.9 1.9 0 0 0-1.9-1.9h-6.8L9.9 5.3a1.6 1.6 0 0 0-1.2-.6H5.4a1.9 1.9 0 0 0-1.9 1.9z"/><path d="M3.6 10.2h16.8"/>'),
  compose: S('<path d="M19.4 12.9v5.4a2.2 2.2 0 0 1-2.2 2.2H5.7a2.2 2.2 0 0 1-2.2-2.2V6.8a2.2 2.2 0 0 1 2.2-2.2h5.6"/><path d="M17.6 3.2a1.8 1.8 0 0 1 2.6 2.6l-8.3 8.3-3.5.9.9-3.5z"/>'),
  search: S('<circle cx="10.5" cy="10.5" r="6.3"/><path d="m15.2 15.2 5 5"/>'),
  more: S('<circle cx="12" cy="12" r="8.6"/><circle cx="8" cy="12" r=".9" fill="currentColor"/><circle cx="12" cy="12" r=".9" fill="currentColor"/><circle cx="16" cy="12" r=".9" fill="currentColor"/>'),
  sidebar: S('<rect x="3" y="4.5" width="18" height="15" rx="2.4"/><path d="M9.5 4.6v14.8"/><path d="M5.4 8h1.9M5.4 10.7h1.9M5.4 13.4h1.9"/>'),
  chevronDown: S('<path d="m6 9 6 6 6-6"/>'),
  chevronRight: S('<path d="m9 6 6 6-6 6"/>'),
  plus: S('<path d="M12 5v14M5 12h14"/>'),
  plusCircle: S('<circle cx="12" cy="12" r="8.6"/><path d="M12 8v8M8 12h8"/>'),
  xmark: S('<path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/>'),
  gear: S('<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.3M12 18.9v2.3M21.2 12h-2.3M5.1 12H2.8M18.5 5.5l-1.6 1.6M7.1 16.9l-1.6 1.6M18.5 18.5l-1.6-1.6M7.1 7.1 5.5 5.5"/><circle cx="12" cy="12" r="6.6"/>'),
  check: S('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  arrowRight: S('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  refresh: S('<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.6 4.5v4.4h-4.4"/>'),
  download: S('<path d="M12 4v11M7.5 10.8 12 15.3l4.5-4.5"/><path d="M5 19.5h14"/>'),
  doc: S('<path d="M14 3.5H7.2A1.7 1.7 0 0 0 5.5 5.2v13.6a1.7 1.7 0 0 0 1.7 1.7h9.6a1.7 1.7 0 0 0 1.7-1.7V8z"/><path d="M13.8 3.6V8.2h4.5"/>'),
  trash: S('<path d="M4.5 6.8h15"/><path d="M9 6.8V4.9a.9.9 0 0 1 .9-.9h4.2a.9.9 0 0 1 .9.9v1.9"/><path d="M6.2 6.8 7 19.3a1.6 1.6 0 0 0 1.6 1.5h6.8a1.6 1.6 0 0 0 1.6-1.5l.8-12.5"/><path d="M10 10.5v6.5M14 10.5v6.5"/>'),
  moon: S('<path d="M19.5 14.6A8 8 0 0 1 9.4 4.5a8 8 0 1 0 10.1 10.1z"/>'),
  sunSmall: S('<circle cx="12" cy="12" r="4.6"/><path d="M12 1.6v2.2M12 20.2v2.2M1.6 12h2.2M20.2 12h2.2M4.65 4.65l1.55 1.55M17.8 17.8l1.55 1.55M19.35 4.65l-1.55 1.55M6.2 17.8l-1.55 1.55"/>'),
  info: S('<circle cx="12" cy="12" r="8.6"/><path d="M12 11v5.2"/><circle cx="12" cy="7.9" r=".9" fill="currentColor"/>'),
  // Solid pear with a bite out of its right side and a detached leaf.
  pearSolid: `<svg viewBox="0 0 24 24" fill="currentColor"><defs><mask id="pd-bite"><rect width="24" height="24" fill="#fff"/><circle cx="18.6" cy="15.2" r="2.7" fill="#000"/></mask></defs><g mask="url(#pd-bite)"><path d="M12 7.9c-2.1 0-3.4 1.5-3.7 3.3-.2 1.2-.9 2-1.7 3.1-.7 1-1.1 2.1-1.1 3.2 0 3.1 2.9 5.5 6.5 5.5s6.5-2.4 6.5-5.5c0-1.1-.4-2.2-1.1-3.2-.8-1.1-1.5-1.9-1.7-3.1-.3-1.8-1.6-3.3-3.7-3.3z"/></g><path d="M11.5 8.3c-.1-1.6.3-3 1.1-4.1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M13.5 5c1-1.9 3.1-2.8 5.2-2.3-.5 2-2.6 3.4-5.2 2.3z"/></svg>`,

  // Pear DB
  database: S('<ellipse cx="12" cy="6.2" rx="7" ry="2.7"/><path d="M5 6.2v11.6c0 1.5 3.1 2.7 7 2.7s7-1.2 7-2.7V6.2"/><path d="M5 12c0 1.5 3.1 2.7 7 2.7s7-1.2 7-2.7"/>'),
  table: S('<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/><path d="M3.6 9.5h16.8M3.6 14.5h16.8M9.5 9.6v9.8"/>'),
  view: S('<path d="M2.8 12c2.2-3.9 5.4-5.9 9.2-5.9s7 2 9.2 5.9c-2.2 3.9-5.4 5.9-9.2 5.9S5 15.900 2.8 12z"/><circle cx="12" cy="12" r="2.8"/>'),
  procedure: S('<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/><path d="m7.5 9.5 3 2.5-3 2.500M12.500 15h4"/>'),
  function: S('<path d="M14.800 5.200c-1.900-.5-3 .4-3.300 2.300l-1.500 9c-.3 1.900-1.400 2.800-3.300 2.300"/><path d="M7.800 10.500h6.700"/><path d="m14.500 14 4 5.500M18.500 14l-4 5.500" stroke-width="1.400"/>'),
  key: S('<circle cx="8" cy="15.500" r="3.700"/><path d="M10.700 12.800 19 4.500M16 7.500l2.300 2.300M13.600 9.900l1.700 1.700"/>'),
  play: S('<path d="M8 5.300v13.400a.6.6 0 0 0 .9.500l10.700-6.700a.6.6 0 0 0 0-1L8.900 4.800a.6.6 0 0 0-.9.500z"/>', true),
  stop: S('<rect x="6" y="6" width="12" height="12" rx="2.200"/>', true),
  history: S('<path d="M4.500 12a7.500 7.500 0 1 0 2.300-5.400"/><path d="M4.400 4.500v4.400h4.400"/><path d="M12 8v4.300l2.800 1.700"/>'),
  save: S('<path d="M5.200 3.500h10.600l3.700 3.700v11.600a1.700 1.700 0 0 1-1.700 1.700H5.200a1.700 1.700 0 0 1-1.700-1.700V5.200a1.700 1.700 0 0 1 1.700-1.700z"/><path d="M7.500 3.600v4.600h7V3.600M7.500 20.400v-6h9v6"/>'),
  copy: S('<rect x="8.500" y="8.500" width="12" height="12" rx="2.200"/><path d="M15.500 8.400V5.700a2.200 2.200 0 0 0-2.200-2.200H5.700a2.200 2.200 0 0 0-2.200 2.200v7.600a2.200 2.200 0 0 0 2.200 2.200h2.700"/>'),
  pencil: S('<path d="M16.800 4.200a2 2 0 0 1 2.900 2.900L8.500 18.300l-4 1.100 1.100-4z"/><path d="m14.800 6.200 2.900 2.900"/>'),
  plug: S('<path d="M9 3.500v4M15 3.500v4"/><path d="M6.500 7.500h11v3.800a5.500 5.500 0 0 1-11 0z"/><path d="M12 16.800v3.700"/>'),
  unplug: S('<path d="M9 3.500v4M15 3.500v4"/><path d="M6.500 7.500h11v3.800a5.500 5.500 0 0 1-11 0z"/><path d="M12 16.800v3.700"/><path d="M4 4l16 16" stroke-width="1.800"/>'),
  code: S('<path d="m8.500 7.500-4.500 4.500 4.500 4.500M15.500 7.500l4.500 4.500-4.500 4.500M13.500 5l-3 14"/>'),
  server: S('<rect x="3.500" y="4.500" width="17" height="6.200" rx="1.800"/><rect x="3.500" y="13.300" width="17" height="6.200" rx="1.800"/><path d="M7 7.600h.01M7 16.400h.01" stroke-width="2.200"/><path d="M11 7.600h6M11 16.400h6"/>'),
  rows: S('<path d="M4 6.500h16M4 12h16M4 17.500h16"/>'),
  sortUp: S('<path d="m7 14 5-5 5 5"/>'),
  sortDown: S('<path d="m7 10 5 5 5-5"/>'),
  warning: S('<path d="M12 4.200 2.900 19.500h18.200z"/><path d="M12 10v4.500"/><circle cx="12" cy="17" r=".9" fill="currentColor"/>'),
  undo: S('<path d="M9.5 6 4 11.3l5.5 5.3"/><path d="M4.3 11.3h9.2c3.7 0 6.5 2.6 6.5 6.7"/>'),
  clock: S('<circle cx="12" cy="12" r="8.600"/><path d="M12 7.500V12l3 2"/>'),
};

export function icon(name, cls = "") {
  return `<span class="icon ${cls}" aria-hidden="true">${ICONS[name] || ""}</span>`;
}

export const KIND_ICON = { table: "table", view: "view", procedure: "procedure", function: "function" };
