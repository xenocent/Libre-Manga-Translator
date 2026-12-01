import * as ort from "onnxruntime-web/all";
import { createRunLock, fetchAsImageBitmap, downloadArtifactFromUrl, downloadArtifactHF, yieldToMain } from "../utils";
import { DefaultConfig, normalizeDetectionModel } from "../configs";
import { gpuEnabledFor } from "../gpu-runtime";
import { runRtDetrDetection } from "./rtdetr";
import { runComicTextDetection } from "./comictext";
import { clearSegmentation } from "./segmentation";

ort.env.wasm.wasmPaths = browser.runtime.getURL("/");

let session: ort.InferenceSession | null = null;
let currentModelName: string | null = null;
const runExclusive = createRunLock("detection");

export const UNKNOWN_DETECTION_MODEL_MESSAGE = (model: string) =>
  `Unknown detection model "${model}". Re-run the setup wizard to pick a supported model: extension popup → Config tab → "Launch first-run setup wizard" (or page sidebar → System tab → Setup wizard → Launch Wizard).`;

async function loadDetectionSession(
  model: string,
  signal?: AbortSignal,
): Promise<ort.InferenceSession> {
  // Detection has its own GPU toggle (LMT-028): turning recognition off must
  // not silently force the detector to CPU.
  const gpu = gpuEnabledFor("detection");
  if (model === "comic-bubble") {
    return (await downloadArtifactHF(
      DefaultConfig.rtdetrModelRepo,
      "detector-v4-s_int8.onnx",
      false,
      { gpu, signal },
    )) as ort.InferenceSession;
  }

  if (model === "comic-text-detector") {
    return await downloadArtifactFromUrl(
      DefaultConfig.comicTextDetectorUrl,
      "comic-text-detector",
      { gpu, signal },
    );
  }

  throw new Error(UNKNOWN_DETECTION_MODEL_MESSAGE(model));
}

export async function releaseDetection(): Promise<void> {
  if (session) {
    try {
      await session.release();
    } catch (error) {
      console.warn("Failed to cleanly release the detection session:", error);
    }
    session = null;
    currentModelName = null;
  }
}

export const IMAGE_DOWNLOAD_TIMEOUT_MS = 20_000;

export async function fetchBitmapBounded(
  imageSrc: string,
  signal?: AbortSignal,
): Promise<ImageBitmap> {
  const timeout = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS);
  try {
    return await fetchAsImageBitmap(
      imageSrc,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
  } catch (error) {
    if (timeout.aborted && !signal?.aborted) {
      throw new Error("Image download timed out (20s)");
    }
    throw error;
  }
}

export async function detectTextBubble(
  imageSrc: string,
  minConfidence: number = DefaultConfig.detectionMinConfidence,
  requestedModel: string = DefaultConfig.detectionModels[0].id,
  signal?: AbortSignal,
): Promise<Bbox[]> {
  // Defensive: ensure valid detection model id at the gate.
  requestedModel = normalizeDetectionModel(requestedModel);

  // Download the page BEFORE taking the global model lock so a slow CDN can't
  // stall other pages' model runs. The job deadline only starts at lock
  // acquisition, so bound the download separately.
  const bitmap = await fetchBitmapBounded(imageSrc, signal);
  try {
  const result = await runExclusive(async () => {
    if (session && currentModelName !== requestedModel) {
      try {
        await session.release();
      } catch (error) {
        console.warn("Failed to cleanly release the previous session:", error);
      }
      session = null;
    }

    if (!session) {
      const loadedSession = await loadDetectionSession(requestedModel, signal);
      if (signal?.aborted) {
        await loadedSession.release().catch(() => undefined);
        signal.throwIfAborted();
      }
      session = loadedSession;
      currentModelName = requestedModel;
    }

    if (!session) throw new Error("Detection session uninitialized");
    signal?.throwIfAborted();
    await yieldToMain();

    if (requestedModel === "comic-bubble") {
      clearSegmentation();
      return await runRtDetrDetection(session, bitmap, minConfidence, signal);
    } else if (requestedModel === "comic-text-detector") {
      return await runComicTextDetection(session, imageSrc, bitmap, minConfidence, signal);
    } else {
      throw new Error(UNKNOWN_DETECTION_MODEL_MESSAGE(requestedModel));
    }
  }, signal);

  await yieldToMain();
  return result;
  } finally {
    bitmap.close(); // idempotent; run functions also close on their own
  }
}
