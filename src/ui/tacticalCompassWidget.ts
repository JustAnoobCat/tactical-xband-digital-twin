/**
 * Tactical X-Band Air-to-Ground Network Digital Twin
 * Interactive Scientific Compass Rose Widget (UX-MAP-PARITY-01)
 *
 * Renders a high-DPI vector SVG 360° compass rose pinned to the top-right corner
 * of the map viewport in BOTH 2D Radar and Geo (MapLibre) modes.
 * - Zero innerHTML (strict SVG DOM creation via document.createElementNS)
 * - 10° minor ticks, 30° major ticks, crisp N / E / S / W cardinal markers
 * - High-contrast red True North needle + fixed inner lubber line
 * - Live numeric heading readout (HDG 000° .. HDG 359°)
 * - 1-click North-Up reset & compact Center-on-ACN quick action
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Normalizes any finite heading/bearing angle in degrees into [0, 360).
 */
export function normalizeHeadingDeg(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const wrapped = ((deg % 360) + 360) % 360;
  return wrapped === 360 || Object.is(wrapped, -0) ? 0 : wrapped;
}

/**
 * Formats a bearing/heading angle into a 3-digit tactical compass readout:
 * e.g. 0 -> "HDG 000°", 42.4 -> "HDG 042°", 359.7 -> "HDG 000°".
 */
export function formatHeadingReadout(deg: number): string {
  const norm = normalizeHeadingDeg(deg);
  const rounded = Math.round(norm) % 360;
  return `HDG ${String(rounded).padStart(3, '0')}°`;
}

export interface AcnHeadingInputs {
  readonly acnHeadingDeg?: number | null;
  readonly velX?: number | null;
  readonly velY?: number | null;
  readonly headingRad?: number | null;
}

/**
 * Resolves the true aircraft compass heading in degrees CW from North [0, 360).
 * Prioritizes instantaneous ENU velocity vector (velX=East, velY=North) whenever
 * the aircraft is moving (> 0.25 m/s) so the icon always faces its true travel direction.
 */
export function resolveAcnHeadingDeg(inputs: AcnHeadingInputs): number {
  const vx = typeof inputs.velX === 'number' && Number.isFinite(inputs.velX) ? inputs.velX : 0;
  const vy = typeof inputs.velY === 'number' && Number.isFinite(inputs.velY) ? inputs.velY : 0;
  if (Math.hypot(vx, vy) > 0.25) {
    return normalizeHeadingDeg((Math.atan2(vx, vy) * 180) / Math.PI);
  }
  if (typeof inputs.acnHeadingDeg === 'number' && Number.isFinite(inputs.acnHeadingDeg)) {
    return normalizeHeadingDeg(inputs.acnHeadingDeg);
  }
  if (typeof inputs.headingRad === 'number' && Number.isFinite(inputs.headingRad)) {
    return normalizeHeadingDeg((inputs.headingRad * 180) / Math.PI);
  }
  return 0;
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    el.setAttribute(key, String(value));
  }
  return el;
}

export interface TacticalCompassWidgetOptions {
  readonly container: HTMLElement;
  readonly onResetNorth: () => void;
  readonly onCenterAcn?: () => void;
}

export class TacticalCompassWidget {
  private readonly rootEl: HTMLDivElement;
  private readonly compassBtnEl: HTMLButtonElement;
  private readonly dialGroupEl: SVGGElement;
  private readonly hdgReadoutEl: HTMLSpanElement;
  private readonly northQuickBtnEl: HTMLButtonElement;
  private readonly centerAcnBtnEl: HTMLButtonElement | null;
  private lastBearingRounded = Number.NaN;
  private lastPitchRounded = Number.NaN;
  private currentBearingDeg = 0;

  constructor(options: TacticalCompassWidgetOptions) {
    this.rootEl = document.createElement('div');
    this.rootEl.id = 'tactical-compass-widget';
    this.rootEl.className = 'tactical-compass-widget';
    this.rootEl.setAttribute('aria-label', 'Map compass rose and orientation controls');

    this.compassBtnEl = document.createElement('button');
    this.compassBtnEl.id = 'btn-map-compass-reset';
    this.compassBtnEl.type = 'button';
    this.compassBtnEl.className = 'tactical-compass-btn';
    this.compassBtnEl.setAttribute('aria-label', 'Reset map north-up');
    this.compassBtnEl.title = 'Click to reset North-Up (000°). Right-click + drag map to rotate.';

    // Build crisp 68x68 scientific vector SVG compass rose
    const svg = createSvgEl('svg', {
      viewBox: '0 0 68 68',
      width: 52,
      height: 52,
      class: 'tactical-compass-svg',
      'aria-hidden': 'true',
    });

    // Outer bezel ring & dark matte dial face
    svg.appendChild(
      createSvgEl('circle', {
        cx: 34,
        cy: 34,
        r: 31.5,
        fill: 'rgba(13, 16, 21, 0.92)',
        stroke: 'rgba(148, 163, 184, 0.35)',
        'stroke-width': 1.2,
      })
    );
    svg.appendChild(
      createSvgEl('circle', {
        cx: 34,
        cy: 34,
        r: 23.5,
        fill: 'none',
        stroke: 'rgba(56, 189, 248, 0.16)',
        'stroke-width': 0.8,
      })
    );

    // Rotating 360° bezel dial group
    this.dialGroupEl = createSvgEl('g', {
      class: 'tactical-compass-dial',
      transform: 'rotate(0 34 34)',
    });

    // Degree ticks every 10°, major ticks every 30°
    for (let deg = 0; deg < 360; deg += 10) {
      const isCardinal = deg % 90 === 0;
      const isMajor = deg % 30 === 0;
      const rad = ((deg - 90) * Math.PI) / 180;
      const rOuter = 30.2;
      const rInner = isCardinal ? 25.0 : isMajor ? 26.2 : 27.9;
      const x1 = 34 + Math.cos(rad) * rInner;
      const y1 = 34 + Math.sin(rad) * rInner;
      const x2 = 34 + Math.cos(rad) * rOuter;
      const y2 = 34 + Math.sin(rad) * rOuter;
      this.dialGroupEl.appendChild(
        createSvgEl('line', {
          x1: x1.toFixed(2),
          y1: y1.toFixed(2),
          x2: x2.toFixed(2),
          y2: y2.toFixed(2),
          stroke: deg === 0 ? '#ef4444' : isMajor ? 'rgba(226, 232, 240, 0.72)' : 'rgba(148, 163, 184, 0.35)',
          'stroke-width': isCardinal ? 1.5 : isMajor ? 1.1 : 0.75,
          'stroke-linecap': 'round',
        })
      );
    }

    // Crisp N / E / S / W cardinal markers inside bezel
    const cardinals: ReadonlyArray<{ label: string; x: number; y: number; fill: string; weight: string }> = [
      { label: 'N', x: 34, y: 18.6, fill: '#ef4444', weight: '700' },
      { label: 'E', x: 50.2, y: 34.4, fill: '#cbd5e1', weight: '600' },
      { label: 'S', x: 34, y: 50.8, fill: '#94a3b8', weight: '600' },
      { label: 'W', x: 17.8, y: 34.4, fill: '#cbd5e1', weight: '600' },
    ];
    for (const c of cardinals) {
      const txt = createSvgEl('text', {
        x: c.x,
        y: c.y,
        fill: c.fill,
        'font-size': '10',
        'font-weight': c.weight,
        'font-family': 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        'text-anchor': 'middle',
        'dominant-baseline': 'central',
      });
      txt.textContent = c.label;
      this.dialGroupEl.appendChild(txt);
    }

    // High-contrast Red True North pointer needle + steel South counterweight
    this.dialGroupEl.appendChild(
      createSvgEl('polygon', {
        points: '34,22.2 37.2,34 34,32.2 30.8,34',
        fill: '#ef4444',
      })
    );
    this.dialGroupEl.appendChild(
      createSvgEl('polygon', {
        points: '34,45.8 37.2,34 34,35.8 30.8,34',
        fill: 'rgba(148, 163, 184, 0.55)',
      })
    );
    svg.appendChild(this.dialGroupEl);

    // Fixed inner lubber line at top (viewport-up index) + center pivot
    svg.appendChild(
      createSvgEl('polygon', {
        points: '34,1.6 36.4,5.6 31.6,5.6',
        fill: '#38bdf8',
      })
    );
    svg.appendChild(
      createSvgEl('circle', {
        cx: 34,
        cy: 34,
        r: 2.1,
        fill: '#e2e8f0',
        stroke: '#0d1015',
        'stroke-width': 0.9,
      })
    );

    this.hdgReadoutEl = document.createElement('span');
    this.hdgReadoutEl.id = 'map-compass-hdg';
    this.hdgReadoutEl.className = 'tactical-compass-hdg';
    this.hdgReadoutEl.textContent = 'HDG 000°';

    this.compassBtnEl.appendChild(svg);
    this.compassBtnEl.appendChild(this.hdgReadoutEl);
    this.compassBtnEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      options.onResetNorth();
    });

    // Compact quick-action pill strip below rose
    const actionsRow = document.createElement('div');
    actionsRow.className = 'tactical-compass-actions';

    this.northQuickBtnEl = document.createElement('button');
    this.northQuickBtnEl.id = 'btn-compass-north-reset';
    this.northQuickBtnEl.type = 'button';
    this.northQuickBtnEl.className = 'tactical-compass-mini-btn';
    this.northQuickBtnEl.textContent = 'N↑';
    this.northQuickBtnEl.title = 'Reset North-Up (bearing 000°)';
    this.northQuickBtnEl.setAttribute('aria-label', 'Reset North-Up');
    this.northQuickBtnEl.addEventListener('click', (ev) => {
      ev.stopPropagation();
      options.onResetNorth();
    });
    actionsRow.appendChild(this.northQuickBtnEl);

    if (options.onCenterAcn) {
      this.centerAcnBtnEl = document.createElement('button');
      this.centerAcnBtnEl.id = 'btn-compass-center-acn';
      this.centerAcnBtnEl.type = 'button';
      this.centerAcnBtnEl.className = 'tactical-compass-mini-btn';
      this.centerAcnBtnEl.textContent = 'ACN';
      this.centerAcnBtnEl.title = 'Center map on airborne relay (ACN)';
      this.centerAcnBtnEl.setAttribute('aria-label', 'Center map on ACN');
      this.centerAcnBtnEl.addEventListener('click', (ev) => {
        ev.stopPropagation();
        options.onCenterAcn?.();
      });
      actionsRow.appendChild(this.centerAcnBtnEl);
    } else {
      this.centerAcnBtnEl = null;
    }

    this.rootEl.appendChild(this.compassBtnEl);
    this.rootEl.appendChild(actionsRow);
    options.container.appendChild(this.rootEl);

    this.setBearing(0, 0);
  }

  public getBearingDeg(): number {
    return this.currentBearingDeg;
  }

  public setBearing(bearingDeg: number, pitchDeg = 0): void {
    const norm = normalizeHeadingDeg(bearingDeg);
    const safePitch = Number.isFinite(pitchDeg) ? Math.max(0, pitchDeg) : 0;
    const bearingKey = Math.round(norm * 10);
    const pitchKey = Math.round(safePitch * 10);
    this.currentBearingDeg = norm;
    if (bearingKey === this.lastBearingRounded && pitchKey === this.lastPitchRounded) {
      return;
    }
    this.lastBearingRounded = bearingKey;
    this.lastPitchRounded = pitchKey;

    const dialRot = -norm;
    this.dialGroupEl.setAttribute('transform', `rotate(${dialRot.toFixed(1)} 34 34)`);
    this.hdgReadoutEl.textContent = formatHeadingReadout(norm);

    const isRotated = (norm > 0.4 && norm < 359.6) || safePitch > 0.5;
    this.rootEl.classList.toggle('is-rotated', isRotated);
    this.northQuickBtnEl.classList.toggle('is-active', isRotated);
  }

  public setVisible(visible: boolean): void {
    this.rootEl.hidden = !visible;
  }

  public getElement(): HTMLDivElement {
    return this.rootEl;
  }

  public destroy(): void {
    this.rootEl.remove();
  }
}

export function createTacticalCompassWidget(
  options: TacticalCompassWidgetOptions
): TacticalCompassWidget {
  return new TacticalCompassWidget(options);
}
