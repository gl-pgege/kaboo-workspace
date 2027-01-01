import { ArtifactError } from './service';

/** The kinds of screen a preview is pictured on. */
export type ScreenDevice = 'phone' | 'tablet' | 'laptop' | 'desktop' | 'wide';

/** A screen to picture a preview on: its kind (touch and a mobile browser for phones and tablets) and its size. */
export interface PreviewScreen {
  device: ScreenDevice;
  /** Width in CSS pixels. */
  width: number;
  /** Height in CSS pixels. */
  height: number;
}

/** Each kind's usual size: an iPhone, an iPad, a small laptop, a common desktop and a full-HD screen. */
export const SCREENS: Record<ScreenDevice, { width: number; height: number; mobile: boolean }> = {
  phone: { width: 390, height: 844, mobile: true },
  tablet: { width: 834, height: 1194, mobile: true },
  laptop: { width: 1280, height: 800, mobile: false },
  desktop: { width: 1366, height: 900, mobile: false },
  wide: { width: 1920, height: 1080, mobile: false },
};

const WIDTH = { min: 320, max: 2560 };
const HEIGHT = { min: 480, max: 4000 };

/**
 * The screen a request asks for: a kind (desktop when left out), at its usual size unless a width or height is given.
 * Unknown kinds and sizes out of range are refused with what's allowed.
 */
export function previewScreen(device?: string | null, width?: number | null, height?: number | null): PreviewScreen {
  const kind = (device ?? 'desktop') as ScreenDevice;
  if (!(kind in SCREENS)) throw new ArtifactError(`There's no ${device} screen: use ${Object.keys(SCREENS).join(', ')}, with width and height for other sizes`, 'state');
  const size = SCREENS[kind];
  const w = width ?? size.width;
  const h = height ?? size.height;
  if (!Number.isInteger(w) || w < WIDTH.min || w > WIDTH.max) throw new ArtifactError(`A screen is ${WIDTH.min} to ${WIDTH.max} pixels wide`, 'state');
  if (!Number.isInteger(h) || h < HEIGHT.min || h > HEIGHT.max) throw new ArtifactError(`A screen is ${HEIGHT.min} to ${HEIGHT.max} pixels high`, 'state');
  return { device: kind, width: w, height: h };
}
