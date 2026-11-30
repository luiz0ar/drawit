import { CanvasElement } from '../engine/types';
import { IT_COMPONENTS } from '../engine/components';
import { getDefaultCurveControlPoint } from '../engine/hitTest';
import {
  getFreeDrawOptions,
  getFreeDrawStrokePoints,
  getFreeDrawSvgPath,
} from '../engine/freehand';

export interface ExportBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export function computeSceneBounds(elements: CanvasElement[], padding = 20): ExportBounds {
  if (elements.length === 0) {
    return { minX: 0, minY: 0, maxX: 400, maxY: 300, width: 400, height: 300 };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const el of elements) {
    if (el.type === 'freehand') {
      const pts: [number, number, number?][] = (el as any).points || [];
      for (const [px, py] of pts) {
        minX = Math.min(minX, el.x + px);
        minY = Math.min(minY, el.y + py);
        maxX = Math.max(maxX, el.x + px);
        maxY = Math.max(maxY, el.y + py);
      }
    } else if (el.type === 'arrow') {
      const arrow = el as any;
      if (Array.isArray(arrow.points)) {
        for (const pt of arrow.points) {
          minX = Math.min(minX, pt.x);
          minY = Math.min(minY, pt.y);
          maxX = Math.max(maxX, pt.x);
          maxY = Math.max(maxY, pt.y);
        }
      }
    } else {
      minX = Math.min(minX, el.x);
      minY = Math.min(minY, el.y);
      maxX = Math.max(maxX, el.x + el.width);
      maxY = Math.max(maxY, el.y + el.height);
    }
  }

  minX -= padding;
  minY -= padding;
  maxX += padding;
  maxY += padding;

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(10, maxX - minX),
    height: Math.max(10, maxY - minY),
  };
}

export function exportToSvgString(
  elements: CanvasElement[],
  options: { background?: string; padding?: number } = {}
): string {
  const padding = options.padding ?? 20;
  const bounds = computeSceneBounds(elements, padding);
  const bg = options.background;

  let svgContent = '';

  if (bg && bg !== 'transparent') {
    svgContent += `  <rect x="${bounds.minX}" y="${bounds.minY}" width="${bounds.width}" height="${bounds.height}" fill="${bg}" />\n`;
  }

  for (const el of elements) {
    const stroke = el.style?.strokeColor || '#0f172a';
    const fill = el.style?.fillColor || '#ffffff';
    const strokeWidth = el.style?.strokeWidth || 2;
    const opacity = (el.style?.opacity ?? 100) / 100;

    switch (el.type) {
      case 'rectangle':
        svgContent += `  <rect x="${el.x}" y="${el.y}" width="${el.width}" height="${el.height}" rx="6" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />\n`;
        if (el.label) {
          const fontSize = (el as any).fontSize || 14;
          svgContent += `  <text x="${el.x + el.width / 2}" y="${el.y + el.height / 2 + fontSize / 3}" font-family="sans-serif" font-size="${fontSize}" font-weight="500" text-anchor="middle" fill="${stroke}">${el.label}</text>\n`;
        }
        break;

      case 'sticky': {
        const fontSize = (el as any).fontSize || 14;
        svgContent += `  <rect x="${el.x}" y="${el.y}" width="${el.width}" height="${el.height}" rx="4" fill="${fill === 'transparent' ? '#fef08a' : fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />\n`;
        if (el.label) {
          svgContent += `  <text x="${el.x + el.width / 2}" y="${el.y + el.height / 2 + fontSize / 3}" font-family="sans-serif" font-size="${fontSize}" font-weight="500" text-anchor="middle" fill="#1e293b">${el.label}</text>\n`;
        }
        break;
      }

      case 'ellipse': {
        const cx = el.x + el.width / 2;
        const cy = el.y + el.height / 2;
        const rx = el.width / 2;
        const ry = el.height / 2;
        svgContent += `  <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />\n`;
        if (el.label) {
          const fontSize = (el as any).fontSize || 14;
          svgContent += `  <text x="${cx}" y="${cy + fontSize / 3}" font-family="sans-serif" font-size="${fontSize}" font-weight="500" text-anchor="middle" fill="${stroke}">${el.label}</text>\n`;
        }
        break;
      }

      case 'diamond': {
        const cx = el.x + el.width / 2;
        const cy = el.y + el.height / 2;
        const points = `${cx},${el.y} ${el.x + el.width},${cy} ${cx},${el.y + el.height} ${el.x},${cy}`;
        svgContent += `  <polygon points="${points}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />\n`;
        if (el.label) {
          const fontSize = (el as any).fontSize || 14;
          svgContent += `  <text x="${cx}" y="${cy + fontSize / 3}" font-family="sans-serif" font-size="${fontSize}" font-weight="500" text-anchor="middle" fill="${stroke}">${el.label}</text>\n`;
        }
        break;
      }

      case 'triangle': {
        const points = `${el.x + el.width / 2},${el.y} ${el.x + el.width},${el.y + el.height} ${el.x},${el.y + el.height}`;
        svgContent += `  <polygon points="${points}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />\n`;
        if (el.label) {
          const fontSize = (el as any).fontSize || 14;
          svgContent += `  <text x="${el.x + el.width / 2}" y="${el.y + el.height * 0.6}" font-family="sans-serif" font-size="${fontSize}" font-weight="500" text-anchor="middle" fill="${stroke}">${el.label}</text>\n`;
        }
        break;
      }

      case 'arrow': {
        const arrow = el as any;
        const pts: { x: number; y: number }[] = arrow.points || [];
        if (pts.length >= 2) {
          const first = pts[0];
          const last = pts[pts.length - 1];
          let headAngle = Math.atan2(last.y - first.y, last.x - first.x);
          let pathD = '';

          if (arrow.routing === 'orthogonal') {
            const midX = (first.x + last.x) / 2;
            pathD = `M ${first.x} ${first.y} L ${midX} ${first.y} L ${midX} ${last.y} L ${last.x} ${last.y}`;
            headAngle = last.x !== midX ? Math.atan2(0, last.x - midX) : Math.atan2(last.y - first.y, 0);
          } else if (arrow.routing === 'curved') {
            const cp = arrow.controlPoint || getDefaultCurveControlPoint(first, last);
            pathD = `M ${first.x} ${first.y} Q ${cp.x} ${cp.y} ${last.x} ${last.y}`;
            headAngle = Math.atan2(last.y - cp.y, last.x - cp.x);
          } else {
            pathD = pts.reduce(
              (acc: string, pt: { x: number; y: number }, idx: number) =>
                idx === 0 ? `M ${pt.x} ${pt.y}` : `${acc} L ${pt.x} ${pt.y}`,
              ''
            );
            const prev = pts[pts.length - 2];
            headAngle = Math.atan2(last.y - prev.y, last.x - prev.x);
          }

          svgContent += `  <path d="${pathD}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}" />\n`;

          // Chevron arrowhead (Excalidraw style)
          const arrowLength = Math.max(14, 12 + strokeWidth * 2.2);
          const arrowAngle = Math.PI / 6;
          const x1 = last.x - arrowLength * Math.cos(headAngle - arrowAngle);
          const y1 = last.y - arrowLength * Math.sin(headAngle - arrowAngle);
          const x2 = last.x - arrowLength * Math.cos(headAngle + arrowAngle);
          const y2 = last.y - arrowLength * Math.sin(headAngle + arrowAngle);
          svgContent += `  <path d="M ${x1} ${y1} L ${last.x} ${last.y} L ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}" />\n`;

          if (arrow.label) {
            const mx = (first.x + last.x) / 2;
            const my = (first.y + last.y) / 2;
            svgContent += `  <text x="${mx}" y="${my}" font-family="sans-serif" font-size="12" font-weight="600" text-anchor="middle" dominant-baseline="middle" fill="${stroke}">${arrow.label}</text>\n`;
          }
        }
        break;
      }

      case 'freehand': {
        const pts: [number, number, number?][] = (el as any).points || [];
        if (pts.length === 0) break;
        const baseSize = Math.max(3, strokeWidth * 3.5);
        if (pts.length === 1) {
          svgContent += `  <circle cx="${el.x + pts[0][0]}" cy="${el.y + pts[0][1]}" r="${(baseSize / 2).toFixed(2)}" fill="${stroke}" opacity="${opacity}" />\n`;
          break;
        }
        const options = getFreeDrawOptions(strokeWidth, true);
        const strokePoints = getFreeDrawStrokePoints(pts, options);
        if (strokePoints.length > 0) {
          const svgPath = getFreeDrawSvgPath(strokePoints);
          svgContent += `  <g transform="translate(${el.x}, ${el.y})">\n`;
          svgContent += `    <path d="${svgPath}" fill="${stroke}" opacity="${opacity}" />\n`;
          svgContent += `  </g>\n`;
        }
        break;
      }

      case 'component': {
        const comp = el as any;
        const compKey = comp.componentKey || comp.componentType;
        const def =
          IT_COMPONENTS[compKey as keyof typeof IT_COMPONENTS] ||
          (compKey === 'nosql' ? IT_COMPONENTS.database : undefined);
        const labelText = comp.label || def?.name || '';
        const fontSize = (el as any).fontSize || 12;
        const radius = Math.min(12, Math.min(el.width, el.height) * 0.18);
        svgContent += `  <g transform="translate(${el.x}, ${el.y})">\n`;
        svgContent += `    <rect width="${el.width}" height="${el.height}" rx="${radius}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}" opacity="${opacity}" />\n`;
        if (def && Array.isArray(def.iconNodes)) {
          const iconSize = Math.min(el.width, el.height) * 0.46;
          const scale = iconSize / 24;
          const iconX = (el.width - iconSize) / 2;
          const iconY = (el.height - iconSize) / 2;
          svgContent += `    <g transform="translate(${iconX}, ${iconY}) scale(${scale})" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" opacity="${opacity}">\n`;
          for (const [tag, attrs] of def.iconNodes) {
            const attrStr = Object.entries(attrs)
              .map(([k, v]) => `${k}="${v}"`)
              .join(' ');
            svgContent += `      <${tag} ${attrStr} />\n`;
          }
          svgContent += `    </g>\n`;
        }
        if (labelText) {
          svgContent += `    <text x="${el.width / 2}" y="${el.height + 16}" font-family="sans-serif" font-size="${fontSize}" font-weight="600" text-anchor="middle" fill="${stroke}">${labelText}</text>\n`;
        }
        svgContent += `  </g>\n`;
        break;
      }

      case 'text': {
        const fontSize = (el as any).fontSize || 20;
        const fontFamily =
          (el as any).fontFamily === 'mono'
            ? 'monospace'
            : (el as any).fontFamily === 'serif'
            ? 'serif'
            : 'sans-serif';
        const content = (el as any).text !== undefined ? (el as any).text : (el.label || '');
        const lines = String(content).split('\n');
        svgContent += `  <g transform="translate(${el.x}, ${el.y})" opacity="${opacity}">\n`;
        for (let i = 0; i < lines.length; i++) {
          svgContent += `    <text x="0" y="${(i + 1) * fontSize}" font-family="${fontFamily}" font-size="${fontSize}" fill="${stroke}">${lines[i]}</text>\n`;
        }
        svgContent += `  </g>\n`;
        break;
      }

      case 'image': {
        const imgEl = el as any;
        if (imgEl.src) {
          svgContent += `  <g transform="translate(${el.x}, ${el.y})" opacity="${opacity}">\n`;
          svgContent += `    <image href="${imgEl.src}" width="${el.width}" height="${el.height}" preserveAspectRatio="none" />\n`;
          svgContent += `  </g>\n`;
        }
        break;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${bounds.minX} ${bounds.minY} ${bounds.width} ${bounds.height}" width="${bounds.width}" height="${bounds.height}">\n${svgContent}</svg>`;
}

/**
 * Converts an SVG string into a base64 or URI-encoded data URL.
 */
export function svgToDataUrl(svg: string): string {
  try {
    const base64 = btoa(unescape(encodeURIComponent(svg)));
    return `data:image/svg+xml;base64,${base64}`;
  } catch {
    return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
  }
}

/**
 * Generates a lightweight, vector-crisp board thumbnail data URL.
 */
export function generateThumbnailSvg(
  elements: CanvasElement[],
  theme: 'dark' | 'light' = 'light'
): string | null {
  if (!elements || elements.length === 0) return null;
  const background = theme === 'dark' ? '#090d16' : '#ffffff';
  const svg = exportToSvgString(elements, { background, padding: 24 });
  return svgToDataUrl(svg);
}

export function downloadSvgFile(
  filename: string,
  elements: CanvasElement[],
  options: { background?: string } = {}
): void {
  const svg = exportToSvgString(elements, options);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.svg') ? filename : `${filename}.svg`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function downloadPngFile(
  filename: string,
  elements: CanvasElement[],
  options: { scale?: number; background?: string } = {}
): Promise<void> {
  const scale = options.scale ?? 2; // Default 2x HiDPI
  const bounds = computeSceneBounds(elements, 20);

  const canvas = document.createElement('canvas');
  canvas.width = bounds.width * scale;
  canvas.height = bounds.height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('Canvas context unavailable'));

  ctx.scale(scale, scale);
  ctx.translate(-bounds.minX, -bounds.minY);

  if (options.background && options.background !== 'transparent') {
    ctx.fillStyle = options.background;
    ctx.fillRect(bounds.minX, bounds.minY, bounds.width, bounds.height);
  }

  // Draw SVG image onto canvas
  const svg = exportToSvgString(elements, options);
  const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  const img = new Image();

  return new Promise<void>((resolve, reject) => {
    img.onload = () => {
      ctx.drawImage(img, bounds.minX, bounds.minY, bounds.width, bounds.height);
      URL.revokeObjectURL(url);

      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error('Failed to generate PNG blob'));
          return;
        }
        const pngUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = pngUrl;
        a.download = filename.endsWith('.png') ? filename : `${filename}.png`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(pngUrl);
        resolve();
      }, 'image/png');
    };
    img.onerror = (e) => {
      URL.revokeObjectURL(url);
      reject(e);
    };
    img.src = url;
  });
}
