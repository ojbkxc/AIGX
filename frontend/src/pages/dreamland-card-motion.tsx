import { useState, type ReactNode } from 'react';
import './dreamland-card-motion.css';

type Scene = { name: string; color: string; duration: number; art: ReactNode };
const scenes: Record<string, Scene> = {
  'sample-warm-night': {
    name: 'radio', color: '#c8daff', duration: 1120,
    art: <><path d="M64 26h5l2-4 3 9 4-14 3 11 3-6 3 4h6" /><path d="M82 13a10 10 0 0 1 10 10M83 8a14 14 0 0 1 14 13" opacity=".65" /><circle cx="65" cy="26" r="1.1" fill="currentColor" /></>,
  },
  'sample-rival': {
    name: 'rooftop-wind', color: '#d7d1ff', duration: 870,
    art: <><path d="M64 24c9 3 16-4 22-3 7 2 8-4 3-6m-26 14c12 3 15-2 23-2m-17 8c6 1 14-4 20-3" /><path d="m68 41 9-3 10 2" opacity=".5" /><path d="m86 12 3 1 3-3" /></>,
  },
  'sample-elf-archivist': {
    name: 'gilded-page', color: '#f4e1a7', duration: 1010,
    art: <><path d="M66 17c8-3 13-1 16 3 3-4 8-5 13-3v19c-5-2-10 0-13 3-4-4-9-5-16-2Zm16 3v19m7-15v7m-3.5-3.5h7" /><path d="m69 23 8 1m-8 4 8 1m-8 3 8 1M88 41l4 5" opacity=".53" /></>,
  },
  'sample-detective': {
    name: 'rain', color: '#d4e4f5', duration: 920,
    art: <><path d="m69 14-5 9m12-11-5 9m12-7-5 9m13-6-5 9M20 89l-5 9m9-2-5 9m13-4-5 9" /><path d="M63 31h29M85 10v35" opacity=".52" /></>,
  },
  'sample-android': {
    name: 'signal', color: '#a4f7ed', duration: 710,
    art: <><path d="M72 17h11l4 7h5M70 28h5l6 8h8M70 40h8l6 3h6" /><circle cx="69" cy="17" r="2" /><circle cx="67" cy="28" r="2" /><circle cx="67" cy="40" r="2" /><path d="M16 105h17m-17 4h10" opacity=".56" /></>,
  },
  'sample-tea-house': {
    name: 'steam', color: '#ffe0b8', duration: 1160,
    art: <><path d="M74 107c-6-5 7-7 2-13-4-4 5-6 4-11m3 24c-4-4 6-6 4-12" /><path d="M67 112h27m-23 0c2 9 15 9 19 0m-21 12h23" /><circle cx="84" cy="75" r=".9" fill="currentColor" /></>,
  },
  'sample-swordswoman': {
    name: 'blade', color: '#d1efff', duration: 680,
    art: <><path d="M41 115C62 99 83 67 93 45c-8 30-23 50-44 70Z" fill="currentColor" opacity=".33" /><path d="m85 57 6-9m-1 6 5-6M22 116l12-5" /><path d="M76 85c5-8 8-13 10-19" /></>,
  },
  'sample-tutor': {
    name: 'desk-lamp', color: '#fff0c7', duration: 960,
    art: <><path d="m78 14 4 8h-9Zm1 2 8 8-4 8m-4 1h12" /><path d="M74 24 63 38l21 1-5-15Z" fill="currentColor" opacity=".2" stroke="none" /><path d="M66 38h11m-9-3h6m-9 6h13" opacity=".66" /></>,
  },
  'sample-architect': {
    name: 'blueprint', color: '#c7e4ff', duration: 900,
    art: <><path d="m65 32 14-15 15 10-13 15-16-10Zm14-15v19m-14-4 29-5m-13 15V24M17 104h15v14H17Z" /><path d="M67 13h25m-26 2v-4m25 4v-4M13 102v18" opacity=".5" /></>,
  },
  'sample-restorer': {
    name: 'gold-dust', color: '#ffdfa3', duration: 1110,
    art: <><path d="M64 25c8-8 21-10 26-6 7 6-11 16-20 15" opacity=".63" /><path d="M79 12v9m-4.5-4.5h9m-11 19v6m-3-3h6" /><circle cx="89" cy="31" r="1.4" fill="currentColor" /><circle cx="64" cy="29" r="1" fill="currentColor" /></>,
  },
};
export default function DreamlandCardMotion({ characterId }: { characterId: string }): JSX.Element | null {
  const [finished, setFinished] = useState(false);
  if (finished) return null;
  if (!Object.prototype.hasOwnProperty.call(scenes, characterId)) return null;
  const scene = scenes[characterId];
  return (
    <svg className="dreamland-card-motion" data-effect={scene.name}
      aria-hidden="true" focusable="false" viewBox="0 0 100 133"
      fill="none" stroke="currentColor" strokeWidth=".85" strokeLinecap="round" strokeLinejoin="round"
      style={{ color: scene.color, animationDuration: `${scene.duration}ms` }}
      onAnimationEnd={() => setFinished(true)}
    >
      {scene.art}
    </svg>
  );
}
