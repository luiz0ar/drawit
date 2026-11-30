import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CanvasEngine, CanvasEngineCallbacks } from '../CanvasEngine';
import { CanvasRenderer } from '../renderer';
import { ImageElement, getElementBoundingBox } from '../types';
import { hitTestElement } from '../hitTest';
import { exportToSvgString } from '../../export/imageExporter';
import { AssetsApi } from '../../../lib/api';

// JSDOM PointerEvent polyfill
if (typeof (globalThis as any).PointerEvent === 'undefined') {
  class MockPointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, params: any = {}) {
      super(type, params);
      this.pointerId = params.pointerId ?? 1;
    }
  }
  (globalThis as any).PointerEvent = MockPointerEvent;
  (window as any).PointerEvent = MockPointerEvent;
}

describe('ImageElement Whiteboard Integration', () => {
  let canvas: HTMLCanvasElement;
  let callbacks: CanvasEngineCallbacks;
  let engine: CanvasEngine;

  const baseStyle = {
    strokeColor: '#000000',
    fillColor: 'transparent',
    strokeWidth: 1,
    strokeStyle: 'solid' as const,
    opacity: 100,
    effect: { type: 'none' as const, intensity: 0 },
  };

  const sampleImage: ImageElement = {
    id: 'image-1',
    type: 'image',
    x: 100,
    y: 100,
    width: 300,
    height: 200,
    rotation: 0,
    zIndex: 1,
    groupIds: [],
    locked: false,
    version: 1,
    style: baseStyle,
    src: 'https://drawit.app/api/assets/sample.png',
    mimeType: 'image/png',
    naturalWidth: 600,
    naturalHeight: 400,
  };

  beforeEach(() => {
    vi.restoreAllMocks();

    canvas = document.createElement('canvas');
    canvas.width = 1200;
    canvas.height = 800;
    Object.defineProperty(canvas, 'clientWidth', { value: 1200, configurable: true });
    Object.defineProperty(canvas, 'clientHeight', { value: 800, configurable: true });
    canvas.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 1200,
      bottom: 800,
      width: 1200,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    const mockCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      closePath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      fill: vi.fn(),
      rect: vi.fn(),
      roundRect: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      clearRect: vi.fn(),
      strokeRect: vi.fn(),
      fillRect: vi.fn(),
      drawImage: vi.fn(),
      setTransform: vi.fn(),
      scale: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      measureText: vi.fn(() => ({ width: 50 })),
      fillText: vi.fn(),
      setLineDash: vi.fn(),
    };

    vi.spyOn(canvas, 'getContext').mockReturnValue(mockCtx as any);

    callbacks = {
      onSelectionChange: vi.fn(),
      onElementsChange: vi.fn(),
      onHistoryChange: vi.fn(),
    };

    engine = new CanvasEngine(canvas, callbacks);
  });

  describe('Hit Testing & Bounding Box', () => {
    it('computes accurate bounding box for image element', () => {
      const bbox = getElementBoundingBox(sampleImage);
      expect(bbox).toEqual({
        minX: 100,
        minY: 100,
        maxX: 400,
        maxY: 300,
      });
    });

    it('hits inside image bounding box', () => {
      // Center of sampleImage (250, 200)
      expect(hitTestElement({ x: 250, y: 200 }, sampleImage)).toBe(true);
      // Top-left boundary
      expect(hitTestElement({ x: 102, y: 102 }, sampleImage)).toBe(true);
      // Outside
      expect(hitTestElement({ x: 50, y: 50 }, sampleImage)).toBe(false);
      expect(hitTestElement({ x: 450, y: 350 }, sampleImage)).toBe(false);
    });
  });

  describe('CanvasRenderer & SVG Export', () => {
    it('renders image element without throwing', () => {
      const ctx = canvas.getContext('2d')!;
      const renderer = new CanvasRenderer(ctx);
      expect(() => {
        renderer.renderElement(sampleImage, false, 'light');
      }).not.toThrow();
    });

    it('exports image element to SVG with image href tag', () => {
      const svg = exportToSvgString([sampleImage]);
      expect(svg).toContain('<image href="https://drawit.app/api/assets/sample.png"');
      expect(svg).toContain('width="300"');
      expect(svg).toContain('height="200"');
    });
  });

  describe('Image Insertion & R2 Upload', () => {
    it('inserts image with optimistic url and updates with R2 response', async () => {
      vi.spyOn(AssetsApi, 'upload').mockResolvedValueOnce({
        asset_id: 'asset-123',
        key: 'assets/user1/image.png',
        url: '/api/assets/assets/user1/image.png',
        size_bytes: 4096,
        content_type: 'image/png',
      });

      const file = new File(['fake-binary-data'], 'test.png', { type: 'image/png' });
      const element = await engine.insertImage(file);

      expect(element.type).toBe('image');
      expect(element.mimeType).toBe('image/png');
      expect(element.assetId).toBe('asset-123');
      expect(element.src).toContain('/assets/assets/user1/image.png');

      const elements = engine.getElements();
      expect(elements).toHaveLength(1);
      expect(elements[0].id).toBe(element.id);
      expect(engine.getSelectedElements().map((el) => el.id)).toEqual([element.id]);
    });

    it('supports Ctrl+Z undo to remove inserted image and Ctrl+Y redo to restore it', async () => {
      vi.spyOn(AssetsApi, 'upload').mockResolvedValueOnce({
        asset_id: 'asset-abc',
        key: 'assets/abc.png',
        url: '/api/assets/abc.png',
        size_bytes: 1024,
        content_type: 'image/png',
      });

      const file = new File(['data'], 'test.png', { type: 'image/png' });
      await engine.insertImage(file);

      expect(engine.getElements()).toHaveLength(1);
      expect(engine.canUndo()).toBe(true);

      // Undo removes the image
      engine.undo();
      expect(engine.getElements()).toHaveLength(0);
      expect(engine.canRedo()).toBe(true);

      // Redo restores the image
      engine.redo();
      expect(engine.getElements()).toHaveLength(1);
      expect(engine.getElements()[0].type).toBe('image');
    });

    it('supports deleting an image and restoring it via undo', async () => {
      vi.spyOn(AssetsApi, 'upload').mockResolvedValueOnce({
        asset_id: 'asset-del',
        key: 'assets/del.png',
        url: '/api/assets/del.png',
        size_bytes: 1024,
        content_type: 'image/png',
      });

      const file = new File(['data'], 'test.png', { type: 'image/png' });
      const inserted = await engine.insertImage(file);

      expect(engine.getElements()).toHaveLength(1);

      // Delete selected image
      engine.deleteSelected();
      expect(engine.getElements()).toHaveLength(0);

      // Undo deletion
      engine.undo();
      expect(engine.getElements()).toHaveLength(1);
      expect(engine.getElements()[0].id).toBe(inserted.id);
    });
  });

  describe('Clipboard Paste Handling', () => {
    it('intercepts paste event with image data and triggers insertImage', async () => {
      const insertSpy = vi.spyOn(engine, 'insertImage').mockImplementation(async () => sampleImage);

      const fakeFile = new File(['png-data'], 'clipboard.png', { type: 'image/png' });
      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
      pasteEvent.clipboardData = {
        items: [
          {
            type: 'image/png',
            getAsFile: () => fakeFile,
          },
        ],
      };

      window.dispatchEvent(pasteEvent);

      expect(insertSpy).toHaveBeenCalledWith(fakeFile);
    });

    it('ignores paste event if active element is an input or textarea', () => {
      const insertSpy = vi.spyOn(engine, 'insertImage');
      const input = document.createElement('input');
      document.body.appendChild(input);

      const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as any;
      Object.defineProperty(pasteEvent, 'target', { value: input });
      pasteEvent.clipboardData = {
        items: [
          {
            type: 'image/png',
            getAsFile: () => new File([''], 'img.png', { type: 'image/png' }),
          },
        ],
      };

      window.dispatchEvent(pasteEvent);

      expect(insertSpy).not.toHaveBeenCalled();
      document.body.removeChild(input);
    });
  });
});
