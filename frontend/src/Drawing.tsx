import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Excalidraw, hashElementsVersion } from "@excalidraw/excalidraw";
import type { ExcalidrawInitialDataState } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import "./drawing.css";

type ExcalidrawProps = ComponentProps<typeof Excalidraw>;
type SceneChange = Parameters<NonNullable<ExcalidrawProps["onChange"]>>;

type Props = {
  path: string;
  value: string;
  onChange: (value: string) => void;
  dark: boolean;
};

type Scene = Record<string, unknown> & {
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
};

type Camera = { scrollX: number; scrollY: number; zoom: { value: number } };

function parseScene(value: string): Scene {
  const scene: unknown = JSON.parse(value);
  if (!scene || typeof scene !== "object" || Array.isArray(scene)) {
    throw new Error("Drawing file must contain an Excalidraw scene object.");
  }
  const candidate = scene as Record<string, unknown>;
  if (candidate.type !== "excalidraw" || ![1,2].includes(Number(candidate.version)) ||
      !Array.isArray(candidate.elements) || candidate.elements.some(el => !el || typeof el !== "object" || typeof el.type !== "string") ||
      (candidate.appState !== undefined && (!candidate.appState || typeof candidate.appState !== "object" || Array.isArray(candidate.appState))) ||
      (candidate.files !== undefined && (!candidate.files || typeof candidate.files !== "object" || Array.isArray(candidate.files)))) {
    throw new Error("Drawing file is not a compatible Excalidraw scene.");
  }
  return candidate as Scene;
}

function cameraKey(path: string) {
  return `pkm:diagram-camera:${path}`;
}

function readCamera(path: string): Camera | undefined {
  try {
    const camera: unknown = JSON.parse(localStorage.getItem(cameraKey(path)) ?? "null");
    if (camera && typeof camera === "object") {
      const { scrollX, scrollY, zoom } = camera as Omit<Camera, "zoom"> & { zoom: number };
      if ([scrollX, scrollY, zoom].every(Number.isFinite) && zoom > 0) return { scrollX, scrollY, zoom: { value: zoom } };
    }
  } catch {
    // A corrupt local preference must not prevent opening a drawing.
  }
  return undefined;
}

function withCamera(scene: Scene, camera?: Camera): Scene {
  return camera ? { ...scene, appState: { ...scene.appState, ...camera } } : scene;
}

function sceneSignature(elements: Parameters<NonNullable<ExcalidrawProps["onChange"]>>[0], appState: Parameters<NonNullable<ExcalidrawProps["onChange"]>>[1], files: Parameters<NonNullable<ExcalidrawProps["onChange"]>>[2]) {
  return JSON.stringify([
    hashElementsVersion(elements),
    appState.viewBackgroundColor,
    appState.gridModeEnabled,
    appState.gridSize,
    appState.gridStep,
    Object.keys(files).sort(),
  ]);
}

function Canvas({ path, value, onChange, dark, readOnly = false }: Props & { readOnly?: boolean }) {
  const baseline = useRef<string | null>(null);
  const [parsedScene] = useState(() => {
    try {
      return { scene: parseScene(value), error: "" };
    } catch (reason) {
      return { scene: null, error: reason instanceof Error ? reason.message : "Could not read drawing." };
    }
  });
  const camera = useMemo(() => readOnly ? undefined : readCamera(path), [path, readOnly]);
  const incomingScene = useMemo(() => parsedScene.scene ? withCamera(parsedScene.scene, camera) : null, [camera, parsedScene]);

  const handleChange: NonNullable<ExcalidrawProps["onChange"]> = useCallback((...change: SceneChange) => {
    const [elements, appState, files] = change;
    const scene = parsedScene.scene;
    const { scrollX, scrollY, zoom } = appState;
    if (!readOnly && !appState.isLoading && [scrollX, scrollY, zoom.value].every(Number.isFinite)) {
      try {
        localStorage.setItem(cameraKey(path), JSON.stringify({ scrollX, scrollY, zoom: zoom.value }));
      } catch {
        // Camera persistence is best-effort; it must not block scene editing.
      }
    }
    if (readOnly || appState.isLoading || !incomingScene || !scene) return;
    const signature = sceneSignature(elements, appState, files);
    if (baseline.current === null) {
      baseline.current = signature;
      return;
    }
    if (signature === baseline.current) return;
    const next = JSON.stringify({
      ...scene,
      elements,
      appState: {
        ...scene.appState,
        viewBackgroundColor: appState.viewBackgroundColor,
        gridModeEnabled: appState.gridModeEnabled,
        gridSize: appState.gridSize,
        gridStep: appState.gridStep,
      },
      files,
    });
    baseline.current = signature;
    onChange(next);
  }, [incomingScene, onChange, parsedScene.scene, path, readOnly]);

  if (parsedScene.error || !incomingScene) return <div className="drawing-error" role="alert">{parsedScene.error || "Could not open drawing."}</div>;
  return <div className="drawing-canvas">
      <Excalidraw
        initialData={{ ...incomingScene, scrollToContent: readOnly } as ExcalidrawInitialDataState}
        onChange={handleChange}
        theme={dark ? "dark" : "light"}
        viewModeEnabled={readOnly}
        validateEmbeddable={false}
        onLinkOpen={(element,event) => {
          if (!/^https?:\/\//i.test(element.link ?? "")) event.preventDefault();
        }}
      />
  </div>;
}

export function Drawing(props: Props) {
  return <Canvas {...props} />;
}

export function DrawingPreview({ path, dark }: { path: string; dark: boolean }) {
  const [value, setValue] = useState<string>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/file?path=${encodeURIComponent(path)}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Could not load drawing (${response.status}).`);
        return response.text();
      })
      .then(setValue)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load drawing.");
      });
    return () => controller.abort();
  }, [path]);
  if (error) return <div className="drawing-error" role="alert">{error}</div>;
  if (value === undefined) return <div className="drawing-loading" role="status">Loading drawing…</div>;
  return <Canvas key={path} path={path} value={value} onChange={() => {}} dark={dark} readOnly />;
}
