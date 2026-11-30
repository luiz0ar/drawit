import { CanvasElement, ElementStyle, ImageElement } from './types';
import {
  ViewportTransform,
  ScreenPoint,
  WorldPoint,
  screenToWorld,
  zoomAtPoint,
  normalizeWheelDelta,
} from './coordinates';
import { AssetsApi } from '../../lib/api';
import {
  hitTestElement,
  hitTestSelectionHandle,
  hitTestArrowHandle,
  ArrowHandle,
  elementIntersectsMarquee,
  ResizeHandle,
} from './hitTest';
import { CanvasRenderer } from './renderer';
import { findClosestAnchor, computeAnchorWorldPosition, AnchorPosition } from './anchors';
import { IT_COMPONENTS } from './components';
import { normalizeFreehandPoints, scaleFreehandPoints } from './freehand';
import {
  hitTestSegmentVsElement,
  detachBoundArrows,
  renderEraserTrail,
  ERASER_CURSOR,
} from './eraser';

export type Tool =
  | 'select'
  | 'hand'
  | 'rectangle'
  | 'ellipse'
  | 'diamond'
  | 'triangle'
  | 'line'
  | 'arrow'
  | 'text'
  | 'sticky'
  | 'freehand'
  | 'eraser'
  | keyof typeof IT_COMPONENTS;

export interface CanvasEngineCallbacks {
  onSelectionChange?: (selectedIds: string[], selectedElements: CanvasElement[]) => void;
  onElementsChange?: (elements: CanvasElement[]) => void;
  onViewportChange?: (viewport: ViewportTransform) => void;
  onHistoryChange?: (canUndo: boolean, canRedo: boolean) => void;
  onToolChange?: (tool: Tool) => void;
  onEditElementText?: (element: CanvasElement, isNew?: boolean) => void;
}

const MAX_HISTORY = 50;

function cloneElements(elements: CanvasElement[]): CanvasElement[] {
  return JSON.parse(JSON.stringify(elements));
}

function getImageDimensions(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    if (
      typeof Image === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      resolve({ width: 400, height: 300 });
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || 400;
      const height = img.naturalHeight || 300;
      URL.revokeObjectURL(url);
      resolve({ width, height });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve({ width: 400, height: 300 });
    };
    img.src = url;
  });
}

export class CanvasEngine {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private renderer: CanvasRenderer;

  private elements: CanvasElement[] = [];
  private selectedIds: Set<string> = new Set();
  private clipboard: CanvasElement[] = [];

  // 50-level Undo/Redo Snapshot Stack (RF-E08)
  private undoStack: CanvasElement[][] = [];
  private redoStack: CanvasElement[][] = [];

  private activeTool: Tool = 'select';
  private viewport: ViewportTransform = { panX: 0, panY: 0, zoom: 1.0 };

  // Pointer & Interaction state
  private isPointerDown = false;
  private isPanning = false;
  private isDraggingElement = false;
  private isCreatingElement = false;
  private isResizingElement = false;
  private isMarqueeSelecting = false;
  private marqueeBox: { startX: number; startY: number; currentX: number; currentY: number } | null = null;
  private activeResizeHandle: ResizeHandle | null = null;
  private resizeInitialElement: CanvasElement | null = null;
  private isDraggingArrowHandle = false;
  private activeArrowHandle: ArrowHandle | null = null;
  private activeArrowInitial: CanvasElement | null = null;
  private isSpacePressed = false;
  private elementsPendingErasure: Set<string> = new Set();
  private eraserTrail: WorldPoint[] = [];
  private isErasing = false;

  private hoveredAnchor: { elementId: string; anchor: AnchorPosition; point: WorldPoint } | null =
    null;
  private alignmentGuides: Array<{ orientation: 'horizontal' | 'vertical'; pos: number }> = [];

  private lastScreenPoint: ScreenPoint = { x: 0, y: 0 };
  private startWorldPoint: WorldPoint = { x: 0, y: 0 };
  private activeElement: CanvasElement | null = null;

  private callbacks: CanvasEngineCallbacks;
  private animationFrameId: number | null = null;
  private isDirty = true;
  private theme: 'light' | 'dark' = 'light';

  private releasePointer(pointerId: number) {
    if (this.canvas.hasPointerCapture(pointerId)) {
      this.canvas.releasePointerCapture(pointerId);
    }
  }

  constructor(canvas: HTMLCanvasElement, callbacks: CanvasEngineCallbacks = {}) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context not available');
    this.ctx = context;
    this.renderer = new CanvasRenderer(context);
    this.renderer.setOnRerender(() => {
      this.isDirty = true;
    });
    this.callbacks = callbacks;

    this.setupEventListeners();
    this.updateCursor(this.lastScreenPoint, screenToWorld(this.lastScreenPoint, this.viewport));
    this.startRenderLoop();
  }

  private pushHistorySnapshot() {
    this.undoStack.push(cloneElements(this.elements));
    if (this.undoStack.length > MAX_HISTORY) {
      this.undoStack.shift();
    }
    this.redoStack = [];
    this.callbacks.onHistoryChange?.(this.canUndo(), this.canRedo());
  }

  public canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  public canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  public undo() {
    if (this.undoStack.length === 0) return;
    const prev = this.undoStack.pop()!;
    this.redoStack.push(cloneElements(this.elements));
    this.elements = prev;
    this.selectedIds.clear();
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
    this.callbacks.onHistoryChange?.(this.canUndo(), this.canRedo());
  }

  public redo() {
    if (this.redoStack.length === 0) return;
    const next = this.redoStack.pop()!;
    this.undoStack.push(cloneElements(this.elements));
    this.elements = next;
    this.selectedIds.clear();
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
    this.callbacks.onHistoryChange?.(this.canUndo(), this.canRedo());
  }

  private notifySelectionChange() {
    this.callbacks.onSelectionChange?.(
      Array.from(this.selectedIds),
      this.getSelectedElements()
    );
  }

  public setTheme(theme: 'light' | 'dark') {
    this.theme = theme;
    this.isDirty = true;
  }

  public setTool(tool: Tool) {
    if (this.isErasing && tool !== 'eraser') {
      this.isErasing = false;
      this.elementsPendingErasure.clear();
      this.eraserTrail = [];
      this.isDirty = true;
    }
    this.activeTool = tool;
    this.updateCursor(this.lastScreenPoint, screenToWorld(this.lastScreenPoint, this.viewport));
    this.callbacks.onToolChange?.(tool);
  }

  public getTool(): Tool {
    return this.activeTool;
  }

  public setViewport(viewport: ViewportTransform) {
    this.viewport = viewport;
    this.isDirty = true;
    this.callbacks.onViewportChange?.(this.viewport);
  }

  public getViewport(): ViewportTransform {
    return this.viewport;
  }

  public setElements(elements: CanvasElement[], resetHistory = true) {
    this.elements = elements;
    if (resetHistory) {
      this.undoStack = [];
      this.redoStack = [];
      this.callbacks.onHistoryChange?.(false, false);
    }
    this.isDirty = true;
  }

  public getElements(): CanvasElement[] {
    return this.elements;
  }

  public getSelectedElements(): CanvasElement[] {
    return this.elements.filter((el) => this.selectedIds.has(el.id));
  }

  /**
   * Updates style properties of all selected elements.
   */
  public updateSelectedStyle(partialStyle: Partial<ElementStyle>) {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        el.style = {
          ...el.style,
          ...partialStyle,
          effect: partialStyle.effect ? { ...el.style.effect, ...partialStyle.effect } : el.style.effect,
        };
      }
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * Updates arrow routing mode ('straight' | 'orthogonal' | 'curved') on selected arrows.
   */
  public updateSelectedRouting(routing: 'straight' | 'orthogonal' | 'curved') {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id) && el.type === 'arrow') {
        (el as any).routing = routing;
      }
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * Accurately measures text bounding dimensions based on canvas font metrics.
   */
  public measureTextDimensions(
    text: string,
    fontSize: number,
    fontFamily: string = 'sans'
  ): { width: number; height: number } {
    const fontFam =
      fontFamily === 'mono'
        ? 'monospace'
        : fontFamily === 'serif'
          ? 'serif'
          : 'sans-serif';
    this.ctx.save();
    this.ctx.font = `${fontSize}px ${fontFam}`;
    const lines = (text || 'Text').split('\n');
    let maxWidth = 0;
    for (const line of lines) {
      const w = this.ctx.measureText(line || ' ').width;
      if (w > maxWidth) maxWidth = w;
    }
    this.ctx.restore();
    const lineHeight = fontSize * 1.3;
    return {
      width: Math.max(30, Math.ceil(maxWidth + 8)),
      height: Math.max(Math.ceil(lineHeight), Math.ceil(lines.length * lineHeight)),
    };
  }

  /**
   * Updates the text/label of a specific element (RF-E04).
   */
  public updateElementText(elementId: string, newText: string) {
    const target = this.elements.find((el) => el.id === elementId);
    if (!target) return;
    this.pushHistorySnapshot();
    if (target.type === 'text') {
      (target as any).text = newText;
      target.label = newText;
      const fontSize = (target as any).fontSize || 20;
      const dims = this.measureTextDimensions(newText, fontSize, (target as any).fontFamily);
      target.width = dims.width;
      target.height = dims.height;
    } else {
      target.label = newText;
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  public updateSelectedFontSize(fontSize: number) {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        (el as any).fontSize = fontSize;
        if (el.type === 'text') {
          const content = (el as any).text !== undefined ? (el as any).text : (el.label || 'Text');
          const dims = this.measureTextDimensions(content, fontSize, (el as any).fontFamily);
          el.width = dims.width;
          el.height = dims.height;
        }
      }
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  public removeElementIfEmpty(elementId: string) {
    const target = this.elements.find((el) => el.id === elementId);
    if (!target) return;
    if (target.type === 'text') {
      const text = ((target as any).text !== undefined ? (target as any).text : target.label || '').trim();
      if (!text) {
        this.elements = this.elements.filter((el) => el.id !== elementId);
        this.selectedIds.delete(elementId);
        this.isDirty = true;
        this.notifySelectionChange();
        this.callbacks.onElementsChange?.(this.elements);
      }
    }
  }

  public setEditingId(id: string | null) {
    this.renderer.setEditingId(id);
    this.isDirty = true;
  }

  public deleteElement(elementId: string) {
    this.pushHistorySnapshot();
    this.elements = this.elements.filter((el) => el.id !== elementId);
    this.selectedIds.delete(elementId);
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * RF-E13: Toggle lock on selected elements
   */
  public toggleLockSelected() {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    const selected = this.getSelectedElements();
    const allLocked = selected.every((el) => el.locked);
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        el.locked = !allLocked;
      }
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * Selects all elements on the canvas
   */
  public selectAll(): void {
    if (this.elements.length === 0) return;
    this.selectedIds.clear();
    for (const el of this.elements) {
      this.selectedIds.add(el.id);
    }
    this.setTool('select');
    this.isDirty = true;
    this.notifySelectionChange();
  }

  /**
   * RF-E10: Copy selected elements to internal clipboard
   */
  public copySelected() {
    const selected = this.getSelectedElements();
    if (selected.length === 0) return;
    this.clipboard = cloneElements(selected);
  }

  /**
   * RF-E10: Paste elements from internal clipboard with +20px offset
   */
  public pasteClipboard() {
    if (this.clipboard.length === 0) return;
    this.pushHistorySnapshot();
    const newIds: string[] = [];
    for (const item of this.clipboard) {
      const copy: CanvasElement = JSON.parse(JSON.stringify(item));
      copy.id = `${copy.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      copy.x += 20;
      copy.y += 20;
      if (copy.type === 'arrow' && Array.isArray((copy as any).points)) {
        (copy as any).points = (copy as any).points.map((pt: { x: number; y: number }) => ({
          x: pt.x + 20,
          y: pt.y + 20,
        }));
        (copy as any).startBinding = undefined;
        (copy as any).endBinding = undefined;
      }
      this.elements.push(copy);
      newIds.push(copy.id);
    }
    // Offset clipboard for subsequent pastes
    for (const item of this.clipboard) {
      item.x += 20;
      item.y += 20;
    }
    this.selectedIds = new Set(newIds);
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * Inserts an image element onto the whiteboard canvas.
   * Immediately displays the image using an optimistic local object URL,
   * uploads binary data to Cloudflare R2 via AssetsApi, and replaces src with storage URL.
   * Fully registered into history snapshot for Ctrl+Z undo and Ctrl+Y redo.
   */
  public async insertImage(
    file: File,
    clientPoint?: ScreenPoint
  ): Promise<ImageElement> {
    this.pushHistorySnapshot();

    const dims = await getImageDimensions(file);
    const MAX_DIM = 600;
    let width = dims.width;
    let height = dims.height;
    if (width > MAX_DIM || height > MAX_DIM) {
      const scale = Math.min(MAX_DIM / width, MAX_DIM / height);
      width = Math.round(width * scale);
      height = Math.round(height * scale);
    }

    let worldX: number;
    let worldY: number;

    if (clientPoint) {
      const wp = screenToWorld(clientPoint, this.viewport);
      worldX = wp.x - width / 2;
      worldY = wp.y - height / 2;
    } else {
      const screenCenter: ScreenPoint = {
        x: (this.canvas.clientWidth || 800) / 2,
        y: (this.canvas.clientHeight || 600) / 2,
      };
      const wp = screenToWorld(screenCenter, this.viewport);
      worldX = wp.x - width / 2;
      worldY = wp.y - height / 2;
    }

    const optimisticSrc =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : '';

    const newElement: ImageElement = {
      id: `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: 'image',
      x: worldX,
      y: worldY,
      width,
      height,
      rotation: 0,
      zIndex: this.elements.length,
      groupIds: [],
      locked: false,
      style: {
        strokeColor: '#000000',
        fillColor: 'transparent',
        strokeWidth: 1,
        strokeStyle: 'solid',
        opacity: 100,
        effect: { type: 'none', intensity: 0 },
      },
      version: 1,
      src: optimisticSrc,
      mimeType: file.type,
      naturalWidth: dims.width,
      naturalHeight: dims.height,
    };

    this.elements.push(newElement);
    this.selectedIds = new Set([newElement.id]);
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);

    // Asynchronously upload to Cloudflare R2
    try {
      const uploadRes = await AssetsApi.upload(file);
      const assetUrl = uploadRes.url.startsWith('http')
        ? uploadRes.url
        : AssetsApi.getAssetUrl(uploadRes.key);

      newElement.src = assetUrl;
      newElement.assetId = uploadRes.asset_id;

      const current = this.elements.find((el) => el.id === newElement.id) as
        | ImageElement
        | undefined;
      if (current) {
        current.src = assetUrl;
        current.assetId = uploadRes.asset_id;
        this.isDirty = true;
        this.callbacks.onElementsChange?.(this.elements);
      }
    } catch (err) {
      console.error('Failed to upload image asset to storage:', err);
    }

    return newElement;
  }

  private onPaste = async (e: ClipboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }

    const items = e.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            await this.insertImage(file);
            return;
          }
        }
      }
    }

    if (this.clipboard.length > 0) {
      e.preventDefault();
      this.pasteClipboard();
    }
  };

  /**
   * Clean Detachment: When elements are deleted, arrows connected to them are detached
   * and frozen at their world anchor point rather than deleted.
   */
  public deleteSelected() {
    if (this.selectedIds.size === 0) return;

    this.pushHistorySnapshot();

    const deletedIds = this.selectedIds;
    const deletedMap = new Map<string, CanvasElement>();
    for (const el of this.elements) {
      if (deletedIds.has(el.id) && !el.locked) {
        deletedMap.set(el.id, el);
      }
    }

    if (deletedMap.size === 0) return;

    detachBoundArrows(this.elements, new Set(deletedMap.keys()));

    this.elements = this.elements.filter((el) => !deletedMap.has(el.id));
    this.selectedIds.clear();
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * RF-E11: Logical grouping of selected elements
   */
  public groupSelected() {
    if (this.selectedIds.size < 2) return;
    this.pushHistorySnapshot();
    const newGroupId = `grp_${Math.random().toString(36).substring(2, 9)}`;
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        if (!el.groupIds) el.groupIds = [];
        el.groupIds.push(newGroupId);
      }
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * RF-E11: Ungroup selected elements
   */
  public ungroupSelected() {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id) && el.groupIds && el.groupIds.length > 0) {
        el.groupIds.pop();
      }
    }
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * RF-E12: Bring selected elements to top of z-order
   */
  public bringToFront() {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    const selected: CanvasElement[] = [];
    const unselected: CanvasElement[] = [];
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        selected.push(el);
      } else {
        unselected.push(el);
      }
    }
    this.elements = [...unselected, ...selected];
    this.isDirty = true;
    this.callbacks.onElementsChange?.(this.elements);
  }

  /**
   * RF-E12: Send selected elements to bottom of z-order
   */
  public sendToBack() {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    const selected: CanvasElement[] = [];
    const unselected: CanvasElement[] = [];
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        selected.push(el);
      } else {
        unselected.push(el);
      }
    }
    this.elements = [...selected, ...unselected];
    this.isDirty = true;
    this.callbacks.onElementsChange?.(this.elements);
  }

  public bringForward() {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    for (let i = this.elements.length - 2; i >= 0; i--) {
      if (
        this.selectedIds.has(this.elements[i].id) &&
        !this.selectedIds.has(this.elements[i + 1].id)
      ) {
        const temp = this.elements[i];
        this.elements[i] = this.elements[i + 1];
        this.elements[i + 1] = temp;
      }
    }
    this.isDirty = true;
    this.callbacks.onElementsChange?.(this.elements);
  }

  public sendBackward() {
    if (this.selectedIds.size === 0) return;
    this.pushHistorySnapshot();
    for (let i = 1; i < this.elements.length; i++) {
      if (
        this.selectedIds.has(this.elements[i].id) &&
        !this.selectedIds.has(this.elements[i - 1].id)
      ) {
        const temp = this.elements[i];
        this.elements[i] = this.elements[i - 1];
        this.elements[i - 1] = temp;
      }
    }
    this.isDirty = true;
    this.callbacks.onElementsChange?.(this.elements);
  }

  public destroy() {
    if (this.animationFrameId !== null) {
      cancelAnimationFrame(this.animationFrameId);
    }
    this.removeEventListeners();
  }

  private startRenderLoop() {
    const loop = () => {
      if (this.isDirty) {
        this.render();
        this.isDirty = false;
      }
      this.animationFrameId = requestAnimationFrame(loop);
    };
    this.animationFrameId = requestAnimationFrame(loop);
  }

  private render() {
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;

    const dpr = window.devicePixelRatio || 1;
    if (
      this.canvas.width !== width * dpr ||
      this.canvas.height !== height * dpr
    ) {
      this.canvas.width = width * dpr;
      this.canvas.height = height * dpr;
      this.ctx.scale(dpr, dpr);
    }

    // 1. Background Grid
    this.renderer.clearAndRenderGrid(this.viewport, width, height, this.theme);

    // 2. Elements
    this.renderer.applyViewport(this.viewport);
    for (const el of this.elements) {
      const isPendingErasure = this.elementsPendingErasure.has(el.id);
      if (el.type === 'arrow') {
        this.renderer.renderArrow(el, this.theme, isPendingErasure);
      } else {
        this.renderer.renderElement(el, isPendingErasure);
      }
    }

    // 3. Magnetic Anchors on hovered target
    if (this.hoveredAnchor) {
      const targetEl = this.elements.find((el) => el.id === this.hoveredAnchor?.elementId);
      if (targetEl) {
        this.renderer.renderMagneticAnchors(targetEl, this.hoveredAnchor.anchor);
      }
    }

    // 4. Selection Box or Arrow Handles (Excalidraw style)
    for (const el of this.elements) {
      if (this.selectedIds.has(el.id)) {
        if (el.type === 'arrow') {
          this.renderer.renderArrowSelection(el, this.viewport);
        } else {
          this.renderer.renderSelectionBox(el, this.viewport);
        }
      }
    }

    // 5. Dynamic Smart Alignment Guides
    this.renderer.renderAlignmentGuides(
      this.alignmentGuides,
      this.viewport,
      width,
      height
    );

    // 6. Area Selection Marquee Rectangle
    if (this.isMarqueeSelecting && this.marqueeBox) {
      this.renderer.renderMarquee(this.marqueeBox, this.viewport);
    }

    // 7. Excalidraw-Style Eraser Trail
    if (this.eraserTrail.length > 1) {
      renderEraserTrail(this.ctx, this.eraserTrail, this.viewport);
    }
  }

  private getResizeCursor(handle: ResizeHandle): string {
    switch (handle) {
      case 'nw':
      case 'se':
        return 'nwse-resize';
      case 'ne':
      case 'sw':
        return 'nesw-resize';
      case 'n':
      case 's':
        return 'ns-resize';
      case 'e':
      case 'w':
        return 'ew-resize';
      case 'rotate':
        return 'grab';
      default:
        return 'default';
    }
  }

  private updateCursor(screenPoint: ScreenPoint, currentWorld: WorldPoint) {
    if (this.isPanning || (this.isPointerDown && this.activeTool === 'hand')) {
      this.canvas.style.cursor = 'grabbing';
      return;
    }
    if (this.activeTool === 'hand' || this.isSpacePressed) {
      this.canvas.style.cursor = 'grab';
      return;
    }
    if (this.isDraggingElement) {
      this.canvas.style.cursor = 'move';
      return;
    }
    if (this.isDraggingArrowHandle) {
      this.canvas.style.cursor = 'crosshair';
      return;
    }
    if (this.isResizingElement && this.activeResizeHandle) {
      this.canvas.style.cursor = this.getResizeCursor(this.activeResizeHandle);
      return;
    }

    if (this.activeTool === 'select') {
      if (this.selectedIds.size === 1) {
        const selectedEl = this.getSelectedElements()[0];
        if (selectedEl && !selectedEl.locked) {
          if (selectedEl.type === 'arrow') {
            const arrowHandle = hitTestArrowHandle(screenPoint, selectedEl, this.viewport);
            if (arrowHandle) {
              this.canvas.style.cursor = 'crosshair';
              return;
            }
          } else {
            const handle = hitTestSelectionHandle(screenPoint, selectedEl, this.viewport);
            if (handle) {
              this.canvas.style.cursor = this.getResizeCursor(handle);
              return;
            }
          }
        }
      }

      for (let i = this.elements.length - 1; i >= 0; i--) {
        if (hitTestElement(currentWorld, this.elements[i])) {
          this.canvas.style.cursor = this.elements[i].locked ? 'not-allowed' : 'move';
          return;
        }
      }

      this.canvas.style.cursor = 'default';
      return;
    }

    if (this.activeTool === 'text') {
      this.canvas.style.cursor = 'text';
      return;
    }

    if (this.activeTool === 'eraser') {
      this.canvas.style.cursor = ERASER_CURSOR;
      return;
    }

    this.canvas.style.cursor = 'crosshair';
  }

  private setupEventListeners() {
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('dblclick', this.onDoubleClick);

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('paste', this.onPaste);
    this.canvas.addEventListener('auxclick', this.onAuxClick);
  }

  private removeEventListeners() {
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);

    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('paste', this.onPaste);
    this.canvas.removeEventListener('auxclick', this.onAuxClick);
  }

  private onAuxClick = (e: MouseEvent) => {
    if (e.button === 1) e.preventDefault();
  };

  private onDoubleClick = (e: MouseEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const screenPoint: ScreenPoint = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    const worldPoint = screenToWorld(screenPoint, this.viewport);

    for (let i = this.elements.length - 1; i >= 0; i--) {
      if (hitTestElement(worldPoint, this.elements[i])) {
        const hit = this.elements[i];
        if (!hit.locked) {
          this.selectedIds.clear();
          this.selectedIds.add(hit.id);
          this.setEditingId(hit.id);
          this.notifySelectionChange();
          this.callbacks.onEditElementText?.(hit, false);
        }
        return;
      }
    }

    // Double-clicking on empty canvas creates text directly at click position
    this.pushHistorySnapshot();
    const strokeColor = this.theme === 'dark' ? '#f3f4f6' : '#1f2937';
    const newTextEl: CanvasElement = {
      id: `text-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: 'text',
      text: 'Texto',
      label: 'Texto',
      fontFamily: 'sans',
      fontSize: 20,
      textAlign: 'left',
      x: worldPoint.x,
      y: worldPoint.y,
      width: 100,
      height: 28,
      rotation: 0,
      zIndex: this.elements.length + 1,
      groupIds: [],
      locked: false,
      style: {
        strokeColor,
        fillColor: 'transparent',
        strokeWidth: 2,
        strokeStyle: 'solid',
        opacity: 100,
        effect: { type: 'none', intensity: 0 },
      },
      version: 1,
    };
    this.elements.push(newTextEl);
    this.selectedIds.clear();
    this.selectedIds.add(newTextEl.id);
    this.activeTool = 'select';
    this.callbacks.onToolChange?.('select');
    this.setEditingId(newTextEl.id);
    this.isDirty = true;
    this.notifySelectionChange();
    this.callbacks.onElementsChange?.(this.elements);
    this.callbacks.onEditElementText?.(newTextEl, true);
    this.isPointerDown = false;
  };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();

    // Zoom with Ctrl / Cmd + Scroll (or trackpad pinch-zoom)
    if (e.ctrlKey || e.metaKey) {
      const rect = this.canvas.getBoundingClientRect();
      const screenPoint: ScreenPoint = {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
      };

      const normalizedDelta = normalizeWheelDelta(e);
      const zoomFactor = Math.pow(0.999, normalizedDelta);
      const targetZoom = this.viewport.zoom * zoomFactor;

      this.viewport = zoomAtPoint(screenPoint, this.viewport, targetZoom);
      this.isDirty = true;
      this.callbacks.onViewportChange?.(this.viewport);
      return;
    }

    // Horizontal pan with Shift + Scroll (Down: right, Up: left)
    if (e.shiftKey) {
      const rawDelta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      let scrollAmount = rawDelta;
      if (e.deltaMode === 1) {
        scrollAmount *= 20;
      } else if (e.deltaMode === 2) {
        scrollAmount *= 500;
      }
      this.viewport.panX -= scrollAmount;
      this.isDirty = true;
      this.callbacks.onViewportChange?.(this.viewport);
      return;
    }

    // Vertical pan with regular Scroll (Down: down, Up: up)
    let scrollAmountX = e.deltaX;
    let scrollAmountY = e.deltaY;
    if (e.deltaMode === 1) {
      scrollAmountX *= 20;
      scrollAmountY *= 20;
    } else if (e.deltaMode === 2) {
      scrollAmountX *= 500;
      scrollAmountY *= 500;
    }
    this.viewport.panX -= scrollAmountX;
    this.viewport.panY -= scrollAmountY;
    this.isDirty = true;
    this.callbacks.onViewportChange?.(this.viewport);
  };

  private onPointerDown = (e: PointerEvent) => {
    this.canvas.setPointerCapture(e.pointerId);
    this.isPointerDown = true;

    const rect = this.canvas.getBoundingClientRect();
    const screenPoint: ScreenPoint = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    this.lastScreenPoint = screenPoint;
    this.startWorldPoint = screenToWorld(screenPoint, this.viewport);

    // Pan with middle click, hand tool or space
    if (e.button === 1 || this.activeTool === 'hand' || this.isSpacePressed) {
      this.isPanning = true;
      return;
    }

    if (e.button !== 0) return;

    // Eraser tool: begin continuous drag-erase or single-click erase (Excalidraw style)
    if (this.activeTool === 'eraser') {
      this.isErasing = true;
      this.elementsPendingErasure.clear();
      this.eraserTrail = [this.startWorldPoint];

      // Check if initial click hit any non-locked element
      for (let i = this.elements.length - 1; i >= 0; i--) {
        const el = this.elements[i];
        if (!el.locked && hitTestElement(this.startWorldPoint, el)) {
          this.elementsPendingErasure.add(el.id);
          break;
        }
      }
      this.isDirty = true;
      return;
    }

    if (this.activeTool === 'select') {
      // 1. Check if user clicked on a handle of a single selected element
      if (this.selectedIds.size === 1) {
        const selectedEl = this.getSelectedElements()[0];
        if (selectedEl && !selectedEl.locked) {
          if (selectedEl.type === 'arrow') {
            const arrowHandle = hitTestArrowHandle(screenPoint, selectedEl, this.viewport);
            if (arrowHandle) {
              this.pushHistorySnapshot();
              this.isDraggingArrowHandle = true;
              this.activeArrowHandle = arrowHandle;
              this.activeArrowInitial = JSON.parse(JSON.stringify(selectedEl));
              return;
            }
          } else {
            const handle = hitTestSelectionHandle(screenPoint, selectedEl, this.viewport);
            if (handle) {
              this.pushHistorySnapshot();
              this.isResizingElement = true;
              this.activeResizeHandle = handle;
              this.resizeInitialElement = JSON.parse(JSON.stringify(selectedEl));
              return;
            }
          }
        }
      }

      // 2. Hit test elements from top to bottom
      let hit: CanvasElement | null = null;
      for (let i = this.elements.length - 1; i >= 0; i--) {
        if (hitTestElement(this.startWorldPoint, this.elements[i])) {
          hit = this.elements[i];
          break;
        }
      }

      if (hit) {
        if (!e.shiftKey && !this.selectedIds.has(hit.id)) {
          this.selectedIds.clear();
        }
        this.selectedIds.add(hit.id);

        // If element belongs to a logical group, also select group members (RF-E11)
        if (hit.groupIds && hit.groupIds.length > 0) {
          const topGroupId = hit.groupIds[hit.groupIds.length - 1];
          for (const el of this.elements) {
            if (el.groupIds && el.groupIds.includes(topGroupId)) {
              this.selectedIds.add(el.id);
            }
          }
        }

        if (!hit.locked) {
          this.pushHistorySnapshot();
          this.isDraggingElement = true;
        }
      } else {
        if (!e.shiftKey) {
          this.selectedIds.clear();
        }
        // Start marquee area selection on empty canvas
        this.isMarqueeSelecting = true;
        this.marqueeBox = {
          startX: this.startWorldPoint.x,
          startY: this.startWorldPoint.y,
          currentX: this.startWorldPoint.x,
          currentY: this.startWorldPoint.y,
        };
      }

      this.isDirty = true;
      this.notifySelectionChange();
      return;
    }

    // Creating Text node or editing clicked element (RF-E04)
    if (this.activeTool === 'text') {
      // Check if clicking on an existing element to edit it directly
      let hit: CanvasElement | null = null;
      for (let i = this.elements.length - 1; i >= 0; i--) {
        if (hitTestElement(this.startWorldPoint, this.elements[i])) {
          hit = this.elements[i];
          break;
        }
      }
      if (hit && !hit.locked) {
        this.selectedIds.clear();
        this.selectedIds.add(hit.id);
        this.activeTool = 'select';
        this.callbacks.onToolChange?.('select');
        this.setEditingId(hit.id);
        this.isDirty = true;
        this.notifySelectionChange();
        this.callbacks.onEditElementText?.(hit, false);
        this.releasePointer(e.pointerId);
        this.isPointerDown = false;
        return;
      }

      this.pushHistorySnapshot();
      const strokeColor = this.theme === 'dark' ? '#f3f4f6' : '#1f2937';
      const newTextEl: CanvasElement = {
        id: `text-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'text',
        text: 'Texto',
        label: 'Texto',
        fontFamily: 'sans',
        fontSize: 20,
        textAlign: 'left',
        x: this.startWorldPoint.x,
        y: this.startWorldPoint.y,
        width: 100,
        height: 28,
        rotation: 0,
        zIndex: this.elements.length + 1,
        groupIds: [],
        locked: false,
        style: {
          strokeColor,
          fillColor: 'transparent',
          strokeWidth: 2,
          strokeStyle: 'solid',
          opacity: 100,
          effect: { type: 'none', intensity: 0 },
        },
        version: 1,
      };
      this.elements.push(newTextEl);
      this.selectedIds.clear();
      this.selectedIds.add(newTextEl.id);
      this.activeTool = 'select';
      this.callbacks.onToolChange?.('select');
      this.setEditingId(newTextEl.id);
      this.isDirty = true;
      this.notifySelectionChange();
      this.callbacks.onElementsChange?.(this.elements);
      this.callbacks.onEditElementText?.(newTextEl, true);
      this.releasePointer(e.pointerId);
      this.isPointerDown = false;
      return;
    }

    // Creating Sticky Note (RF-E04)
    if (this.activeTool === 'sticky') {
      this.pushHistorySnapshot();
      const newSticky: CanvasElement = {
        id: `sticky-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'sticky',
        label: 'Sticky note',
        x: this.startWorldPoint.x - 75,
        y: this.startWorldPoint.y - 65,
        width: 150,
        height: 130,
        rotation: 0,
        zIndex: this.elements.length + 1,
        groupIds: [],
        locked: false,
        style: {
          strokeColor: '#ca8a04',
          fillColor: '#fef08a',
          strokeWidth: 1.5,
          strokeStyle: 'solid',
          opacity: 100,
          effect: { type: 'shadow', intensity: 10 },
        },
        version: 1,
      };
      this.elements.push(newSticky);
      this.selectedIds.clear();
      this.selectedIds.add(newSticky.id);
      this.activeTool = 'select';
      this.isDirty = true;
      this.notifySelectionChange();
      this.callbacks.onElementsChange?.(this.elements);
      return;
    }

    // Creating Freehand Stroke (RF-E05)
    if (this.activeTool === 'freehand') {
      this.pushHistorySnapshot();
      this.isCreatingElement = true;
      const strokeColor = this.theme === 'dark' ? '#f3f4f6' : '#1f2937';
      const initialPressure = e.pressure > 0 ? e.pressure : 0.5;
      this.activeElement = {
        id: `free-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'freehand',
        x: this.startWorldPoint.x,
        y: this.startWorldPoint.y,
        width: 1,
        height: 1,
        rotation: 0,
        zIndex: this.elements.length + 1,
        groupIds: [],
        locked: false,
        style: {
          strokeColor,
          fillColor: 'transparent',
          strokeWidth: 2,
          strokeStyle: 'solid',
          opacity: 100,
          effect: { type: 'none', intensity: 0 },
        },
        version: 1,
        points: [[0, 0, initialPressure]],
      };
      this.elements.push(this.activeElement);
      this.selectedIds.clear();
      this.selectedIds.add(this.activeElement.id);
      this.isDirty = true;
      return;
    }

    // Creating arrow connector
    if (this.activeTool === 'arrow') {
      this.pushHistorySnapshot();
      this.isCreatingElement = true;
      const strokeColor = this.theme === 'dark' ? '#93c5fd' : '#2563eb';

      const startAnchor = findClosestAnchor(this.startWorldPoint, this.elements);
      const startPt = startAnchor ? startAnchor.point : this.startWorldPoint;

      this.activeElement = {
        id: `arrow-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'arrow',
        x: startPt.x,
        y: startPt.y,
        width: 0,
        height: 0,
        rotation: 0,
        zIndex: this.elements.length + 1,
        groupIds: [],
        locked: false,
        style: {
          strokeColor,
          fillColor: 'transparent',
          strokeWidth: 2,
          strokeStyle: 'solid',
          opacity: 100,
          effect: { type: 'none', intensity: 0 },
        },
        version: 1,
        points: [
          { x: startPt.x, y: startPt.y },
          { x: startPt.x, y: startPt.y },
        ],
        startBinding: startAnchor
          ? { elementId: startAnchor.elementId, anchor: startAnchor.anchor }
          : undefined,
        routing: 'straight',
      } as any;

      this.elements.push(this.activeElement!);
      this.selectedIds.clear();
      this.selectedIds.add(this.activeElement!.id);
      this.isDirty = true;
      return;
    }

    // Creating native IT Component (all 20 P0 IT components supported)
    if (this.activeTool in IT_COMPONENTS) {
      this.pushHistorySnapshot();
      const compDef = IT_COMPONENTS[this.activeTool];

      const newComp: CanvasElement = {
        id: `comp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: 'component',
        componentKey: this.activeTool,
        label: compDef.name,
        x: this.startWorldPoint.x - compDef.defaultWidth / 2,
        y: this.startWorldPoint.y - compDef.defaultHeight / 2,
        width: compDef.defaultWidth,
        height: compDef.defaultHeight,
        rotation: 0,
        zIndex: this.elements.length + 1,
        groupIds: [],
        locked: false,
        style: {
          strokeColor: this.theme === 'dark' ? '#ffffff' : '#000',
          fillColor: 'transparent',
          strokeWidth: 2,
          strokeStyle: 'solid',
          opacity: 100,
          effect: { type: 'none', intensity: 0 },
        },
        version: 1,
      } as any;

      this.elements.push(newComp);
      this.selectedIds.clear();
      this.selectedIds.add(newComp.id);
      this.activeTool = 'select';
      this.isDirty = true;
      this.notifySelectionChange();
      this.callbacks.onElementsChange?.(this.elements);
      return;
    }

    // Creating standard geometric shape
    if (
      this.activeTool === 'rectangle' ||
      this.activeTool === 'ellipse' ||
      this.activeTool === 'diamond' ||
      this.activeTool === 'triangle' ||
      this.activeTool === 'line'
    ) {
      this.pushHistorySnapshot();
      this.isCreatingElement = true;
      const strokeColor = this.theme === 'dark' ? '#f3f4f6' : '#1f2937';

      this.activeElement = {
        id: `el-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        type: this.activeTool,
        x: this.startWorldPoint.x,
        y: this.startWorldPoint.y,
        width: 1,
        height: 1,
        rotation: 0,
        zIndex: this.elements.length + 1,
        groupIds: [],
        locked: false,
        style: {
          strokeColor,
          fillColor: 'transparent',
          strokeWidth: 2,
          strokeStyle: 'solid',
          opacity: 100,
          effect: { type: 'none', intensity: 0 },
        },
        version: 1,
      };

      this.elements.push(this.activeElement);
      this.selectedIds.clear();
      this.selectedIds.add(this.activeElement.id);
      this.isDirty = true;
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    const rect = this.canvas.getBoundingClientRect();
    const screenPoint: ScreenPoint = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };

    const deltaScreenX = screenPoint.x - this.lastScreenPoint.x;
    const deltaScreenY = screenPoint.y - this.lastScreenPoint.y;
    this.lastScreenPoint = screenPoint;

    const currentWorld = screenToWorld(screenPoint, this.viewport);

    // Update magnetic anchor highlight while creating arrows
    if (this.activeTool === 'arrow') {
      const snap = findClosestAnchor(currentWorld, this.elements, this.activeElement?.id);
      this.hoveredAnchor = snap || null;
      this.isDirty = true;
    }

    this.updateCursor(screenPoint, currentWorld);

    if (!this.isPointerDown) return;

    if (this.isPanning) {
      this.viewport.panX += deltaScreenX;
      this.viewport.panY += deltaScreenY;
      this.isDirty = true;
      this.callbacks.onViewportChange?.(this.viewport);
      return;
    }

    // Excalidraw-Style Continuous Eraser Drag
    if (this.isErasing) {
      const prevWorld =
        this.eraserTrail.length > 0
          ? this.eraserTrail[this.eraserTrail.length - 1]
          : this.startWorldPoint;
      this.eraserTrail.push(currentWorld);
      if (this.eraserTrail.length > 50) {
        this.eraserTrail.shift();
      }

      for (const el of this.elements) {
        if (!el.locked && !this.elementsPendingErasure.has(el.id)) {
          if (hitTestSegmentVsElement(prevWorld, currentWorld, el)) {
            this.elementsPendingErasure.add(el.id);
          }
        }
      }

      this.isDirty = true;
      return;
    }

    // Marquee area selection
    if (this.isMarqueeSelecting && this.marqueeBox) {
      this.marqueeBox.currentX = currentWorld.x;
      this.marqueeBox.currentY = currentWorld.y;

      const minX = Math.min(this.marqueeBox.startX, this.marqueeBox.currentX);
      const maxX = Math.max(this.marqueeBox.startX, this.marqueeBox.currentX);
      const minY = Math.min(this.marqueeBox.startY, this.marqueeBox.currentY);
      const maxY = Math.max(this.marqueeBox.startY, this.marqueeBox.currentY);

      if (!e.shiftKey) {
        this.selectedIds.clear();
      }

      for (const el of this.elements) {
        if (elementIntersectsMarquee(el, { minX, minY, maxX, maxY })) {
          this.selectedIds.add(el.id);
        }
      }

      this.isDirty = true;
      this.notifySelectionChange();
      return;
    }

    // Interactive 8-handle Resize & Rotation (RF-E09)
    if (this.isResizingElement && this.resizeInitialElement && this.activeResizeHandle) {
      const el = this.elements.find((item) => item.id === this.resizeInitialElement!.id);
      if (!el) return;

      const init = this.resizeInitialElement;
      const dx = currentWorld.x - this.startWorldPoint.x;
      const dy = currentWorld.y - this.startWorldPoint.y;

      if (this.activeResizeHandle === 'rotate') {
        const cx = init.x + init.width / 2;
        const cy = init.y + init.height / 2;
        el.rotation = Math.atan2(currentWorld.y - cy, currentWorld.x - cx) + Math.PI / 2;
      } else {
        const h = this.activeResizeHandle;
        if (h.includes('e')) {
          el.width = Math.max(16, init.width + dx);
        }
        if (h.includes('s')) {
          el.height = Math.max(16, init.height + dy);
        }
        if (h.includes('w')) {
          const newW = Math.max(16, init.width - dx);
          el.x = init.x + (init.width - newW);
          el.width = newW;
        }
        if (h.includes('n')) {
          const newH = Math.max(16, init.height - dy);
          el.y = init.y + (init.height - newH);
          el.height = newH;
        }

        // TEXT / COMPONENT SCALING: Scale font size proportionally when resizing text
        if (el.type === 'text') {
          const initFontSize = (init as any).fontSize || 20;
          let scale = 1;
          if (h === 'e' || h === 'w') {
            scale = el.width / Math.max(10, init.width);
          } else if (h === 's' || h === 'n') {
            scale = el.height / Math.max(10, init.height);
          } else {
            // Corner handles (nw, ne, se, sw)
            const scaleW = el.width / Math.max(10, init.width);
            const scaleH = el.height / Math.max(10, init.height);
            scale = Math.abs(dx) > Math.abs(dy) ? scaleW : scaleH;
          }

          scale = Math.max(0.2, Math.min(10, scale));
          const newFontSize = Math.max(8, Math.min(240, Math.round(initFontSize * scale)));
          (el as any).fontSize = newFontSize;

          const content = (el as any).text !== undefined ? (el as any).text : (el.label || 'Text');
          const dims = this.measureTextDimensions(content, newFontSize, (el as any).fontFamily);

          if (h.includes('w')) {
            el.x = (init.x + init.width) - dims.width;
          }
          if (h.includes('n')) {
            el.y = (init.y + init.height) - dims.height;
          }
          el.width = dims.width;
          el.height = dims.height;
        } else if (el.label) {
          const initFontSize = (init as any).fontSize || (init.type === 'sticky' ? 14 : init.type === 'component' ? 12 : 14);
          const scaleW = el.width / Math.max(10, init.width);
          const scaleH = el.height / Math.max(10, init.height);
          const scale = (scaleW + scaleH) / 2;
          (el as any).fontSize = Math.max(8, Math.min(120, Math.round(initFontSize * scale)));
        } else if (el.type === 'freehand') {
          scaleFreehandPoints(el as any, init as any, el.width, el.height);
        }
      }

      this.recalculateArrowBindings();
      this.isDirty = true;
      return;
    }

    // Interactive Arrow Handle Dragging (Excalidraw style: start, end, and curve bend)
    if (this.isDraggingArrowHandle && this.activeArrowHandle && this.activeArrowInitial) {
      const arrow = this.elements.find((el) => el.id === this.activeArrowInitial!.id) as any;
      if (!arrow || !Array.isArray(arrow.points)) return;

      if (this.activeArrowHandle === 'arrow-start') {
        const snap = findClosestAnchor(currentWorld, this.elements, arrow.id);
        if (snap) {
          this.hoveredAnchor = snap;
          arrow.points[0] = { x: snap.point.x, y: snap.point.y };
          arrow.startBinding = { elementId: snap.elementId, anchor: snap.anchor };
        } else {
          this.hoveredAnchor = null;
          arrow.points[0] = { x: currentWorld.x, y: currentWorld.y };
          arrow.startBinding = undefined;
        }
      } else if (this.activeArrowHandle === 'arrow-end') {
        const snap = findClosestAnchor(currentWorld, this.elements, arrow.id);
        if (snap) {
          this.hoveredAnchor = snap;
          arrow.points[arrow.points.length - 1] = { x: snap.point.x, y: snap.point.y };
          arrow.endBinding = { elementId: snap.elementId, anchor: snap.anchor };
        } else {
          this.hoveredAnchor = null;
          arrow.points[arrow.points.length - 1] = { x: currentWorld.x, y: currentWorld.y };
          arrow.endBinding = undefined;
        }
      } else if (this.activeArrowHandle === 'arrow-mid') {
        arrow.routing = 'curved';
        arrow.controlPoint = { x: currentWorld.x, y: currentWorld.y };
      }

      this.isDirty = true;
      return;
    }

    // Creating freehand stroke
    if (this.isCreatingElement && this.activeElement && this.activeElement.type === 'freehand') {
      const fh = this.activeElement as any;
      const relX = currentWorld.x - fh.x;
      const relY = currentWorld.y - fh.y;
      const pts = fh.points;
      const lastPt = pts[pts.length - 1];
      if (!lastPt || Math.hypot(relX - lastPt[0], relY - lastPt[1]) >= 1) {
        fh.points.push([relX, relY, e.pressure > 0 ? e.pressure : 0.5]);
        fh.width = Math.max(fh.width, Math.abs(relX));
        fh.height = Math.max(fh.height, Math.abs(relY));
        this.isDirty = true;
      }
      return;
    }

    // Creating arrow
    if (this.isCreatingElement && this.activeElement && this.activeElement.type === 'arrow') {
      const arrow = this.activeElement as any;
      let targetPt = currentWorld;

      if (this.hoveredAnchor) {
        targetPt = this.hoveredAnchor.point;
        arrow.endBinding = {
          elementId: this.hoveredAnchor.elementId,
          anchor: this.hoveredAnchor.anchor,
        };
      } else {
        arrow.endBinding = undefined;
      }

      arrow.points[arrow.points.length - 1] = { x: targetPt.x, y: targetPt.y };
      this.isDirty = true;
      return;
    }

    // Creating geometric shape
    if (this.isCreatingElement && this.activeElement) {
      this.activeElement.width = currentWorld.x - this.startWorldPoint.x;
      this.activeElement.height = currentWorld.y - this.startWorldPoint.y;
      this.isDirty = true;
      return;
    }

    // Dragging selected elements & dynamically recalculating arrow bindings
    if (this.isDraggingElement) {
      const deltaWorldX = deltaScreenX / this.viewport.zoom;
      const deltaWorldY = deltaScreenY / this.viewport.zoom;

      for (const el of this.elements) {
        if (this.selectedIds.has(el.id) && !el.locked) {
          el.x += deltaWorldX;
          el.y += deltaWorldY;

          if (el.type === 'arrow' && Array.isArray((el as any).points)) {
            const arrow = el as any;
            arrow.startBinding = undefined;
            arrow.endBinding = undefined;
            for (const pt of arrow.points) {
              pt.x += deltaWorldX;
              pt.y += deltaWorldY;
            }
            if (arrow.controlPoint) {
              arrow.controlPoint.x += deltaWorldX;
              arrow.controlPoint.y += deltaWorldY;
            }
          }
        }
      }

      // Smart alignment snapping (RF-C05, RF-E02)
      this.alignmentGuides = [];
      const SNAP_THRESHOLD = 6 / this.viewport.zoom;
      const draggedEl = this.elements.find(
        (el) => this.selectedIds.has(el.id) && el.type !== 'arrow' && !el.locked
      );

      if (draggedEl) {
        const draggedCenterX = draggedEl.x + draggedEl.width / 2;
        const draggedCenterY = draggedEl.y + draggedEl.height / 2;

        for (const other of this.elements) {
          if (this.selectedIds.has(other.id) || other.type === 'arrow') continue;
          const otherCenterX = other.x + other.width / 2;
          const otherCenterY = other.y + other.height / 2;

          if (Math.abs(draggedCenterY - otherCenterY) < SNAP_THRESHOLD) {
            const snapDeltaY = otherCenterY - draggedCenterY;
            for (const el of this.elements) {
              if (this.selectedIds.has(el.id) && !el.locked) el.y += snapDeltaY;
            }
            this.alignmentGuides.push({ orientation: 'horizontal', pos: otherCenterY });
          }

          if (Math.abs(draggedCenterX - otherCenterX) < SNAP_THRESHOLD) {
            const snapDeltaX = otherCenterX - draggedCenterX;
            for (const el of this.elements) {
              if (this.selectedIds.has(el.id) && !el.locked) el.x += snapDeltaX;
            }
            this.alignmentGuides.push({ orientation: 'vertical', pos: otherCenterX });
          }
        }
      }

      this.recalculateArrowBindings();
      this.isDirty = true;
      return;
    }
  };

  /**
   * Recalculates end/start positions of arrows connected to moved elements.
   */
  private recalculateArrowBindings() {
    const elementMap = new Map<string, CanvasElement>();
    for (const el of this.elements) {
      elementMap.set(el.id, el);
    }

    for (const el of this.elements) {
      if (el.type === 'arrow') {
        const arrow = el as any;
        if (arrow.startBinding && elementMap.has(arrow.startBinding.elementId)) {
          const shape = elementMap.get(arrow.startBinding.elementId)!;
          const pos = computeAnchorWorldPosition(shape, arrow.startBinding.anchor);
          arrow.points[0] = { x: pos.x, y: pos.y };
        }
        if (arrow.endBinding && elementMap.has(arrow.endBinding.elementId)) {
          const shape = elementMap.get(arrow.endBinding.elementId)!;
          const pos = computeAnchorWorldPosition(shape, arrow.endBinding.anchor);
          arrow.points[arrow.points.length - 1] = { x: pos.x, y: pos.y };
        }
      }
    }
  }

  private onPointerUp = (e: PointerEvent) => {
    if (!this.isPointerDown) return;

    this.releasePointer(e.pointerId);

    this.isPointerDown = false;
    this.isPanning = false;
    this.hoveredAnchor = null;
    this.alignmentGuides = [];

    // Excalidraw-Style Atomic Commit for Eraser Gesture
    if (this.isErasing) {
      this.isErasing = false;
      const toDelete = new Set(this.elementsPendingErasure);
      this.elementsPendingErasure.clear();
      this.eraserTrail = [];

      if (toDelete.size > 0) {
        this.pushHistorySnapshot();
        detachBoundArrows(this.elements, toDelete);
        this.elements = this.elements.filter((el) => !toDelete.has(el.id));
        for (const id of toDelete) {
          this.selectedIds.delete(id);
        }
        this.isDirty = true;
        this.notifySelectionChange();
        this.callbacks.onElementsChange?.(this.elements);
      } else {
        this.isDirty = true;
      }
      return;
    }

    if (this.isMarqueeSelecting) {
      this.isMarqueeSelecting = false;
      this.marqueeBox = null;
      this.isDirty = true;
      this.notifySelectionChange();
    }

    if (this.isDraggingArrowHandle) {
      this.isDraggingArrowHandle = false;
      this.activeArrowHandle = null;
      this.activeArrowInitial = null;
      this.hoveredAnchor = null;
      this.isDirty = true;
      this.notifySelectionChange();
      this.callbacks.onElementsChange?.(this.elements);
      return;
    }

    if (this.isResizingElement) {
      this.isResizingElement = false;
      this.activeResizeHandle = null;
      this.resizeInitialElement = null;
      this.notifySelectionChange();
      this.callbacks.onElementsChange?.(this.elements);
      return;
    }

    if (this.isCreatingElement) {
      this.isCreatingElement = false;

      if (this.activeElement) {
        if (this.activeElement.type === 'freehand') {
          normalizeFreehandPoints(this.activeElement as any);
          this.selectedIds.clear();
        } else if (this.activeElement.type === 'arrow') {
          const arrow = this.activeElement as any;
          if (Array.isArray(arrow.points) && arrow.points.length >= 2) {
            const first = arrow.points[0];
            const last = arrow.points[arrow.points.length - 1];
            if (Math.hypot(last.x - first.x, last.y - first.y) < 8) {
              arrow.points[arrow.points.length - 1] = { x: first.x + 100, y: first.y };
            }
          }
        } else {
          if (this.activeElement.width < 0) {
            this.activeElement.x += this.activeElement.width;
            this.activeElement.width = Math.abs(this.activeElement.width);
          }
          if (this.activeElement.height < 0) {
            this.activeElement.y += this.activeElement.height;
            this.activeElement.height = Math.abs(this.activeElement.height);
          }

          if (this.activeElement.width < 5 && this.activeElement.height < 5) {
            this.activeElement.width = 100;
            this.activeElement.height = 60;
          }
        }

        this.notifySelectionChange();
        this.callbacks.onElementsChange?.(this.elements);
        this.activeElement = null;
      }

      if (this.activeTool !== 'freehand') {
        this.activeTool = 'select';
        this.callbacks.onToolChange?.('select');
      }
    }

    if (this.isDraggingElement) {
      this.isDraggingElement = false;
      this.notifySelectionChange();
      this.callbacks.onElementsChange?.(this.elements);
    }

    const rect = this.canvas.getBoundingClientRect();
    const screenPoint: ScreenPoint = {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
    this.updateCursor(screenPoint, screenToWorld(screenPoint, this.viewport));
  };

  private onKeyDown = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }

    if (e.code === 'Space' && !this.isSpacePressed) {
      this.isSpacePressed = true;
      this.updateCursor(this.lastScreenPoint, screenToWorld(this.lastScreenPoint, this.viewport));
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      this.deleteSelected();
    }

    // Undo / Redo / Copy / Paste / Select All / Grouping / Layer ordering shortcuts
    if (e.ctrlKey || e.metaKey) {
      if (e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        this.selectAll();
        return;
      }
      if ((e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
        e.preventDefault();
        this.undo();
        return;
      }
      if (e.key === 'y' || e.key === 'Y' || ((e.key === 'z' || e.key === 'Z') && e.shiftKey)) {
        e.preventDefault();
        this.redo();
        return;
      }
      if (e.key === 'c' || e.key === 'C') {
        e.preventDefault();
        this.copySelected();
        return;
      }
      if (e.key === 'v' || e.key === 'V') {
        // Do not preventDefault here so the browser dispatches the native 'paste' event,
        // allowing clipboard images to be read via e.clipboardData.
        return;
      }
      if (e.key === 'g' && !e.shiftKey) {
        e.preventDefault();
        this.groupSelected();
        return;
      }
      if ((e.key === 'g' || e.key === 'G') && e.shiftKey) {
        e.preventDefault();
        this.ungroupSelected();
        return;
      }
      if (e.key === ']') {
        e.preventDefault();
        this.bringToFront();
        return;
      }
      if (e.key === '[') {
        e.preventDefault();
        this.sendToBack();
        return;
      }
      return;
    }

    if (e.key === '1' || e.key === 'v' || e.key === 'V') this.setTool('select');
    if (e.key === '2' || e.key === 'h' || e.key === 'H') this.setTool('hand');
    if (e.key === 'r' || e.key === 'R') this.setTool('rectangle');
    if (e.key === 'o' || e.key === 'O') this.setTool('ellipse');
    if (e.key === 'd' || e.key === 'D') this.setTool('diamond');
    if (e.key === 'a' || e.key === 'A') this.setTool('arrow');
    if (e.key === 't' || e.key === 'T') this.setTool('text');
    if (e.key === 's' || e.key === 'S') this.setTool('sticky');
    if (e.key === 'p' || e.key === 'P') this.setTool('freehand');
    if (e.key === 'e' || e.key === 'E') this.setTool('eraser');
    if (e.key === 'Escape') {
      if (this.isErasing) {
        this.isErasing = false;
        this.elementsPendingErasure.clear();
        this.eraserTrail = [];
        this.isDirty = true;
        return;
      }
      if (this.activeTool !== 'select') {
        this.setTool('select');
      }
    }
  };

  private onKeyUp = (e: KeyboardEvent) => {
    if (e.code === 'Space') {
      this.isSpacePressed = false;
      this.updateCursor(this.lastScreenPoint, screenToWorld(this.lastScreenPoint, this.viewport));
    }
  };
}
