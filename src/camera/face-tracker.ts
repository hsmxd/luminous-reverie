import type {
  FaceLandmarker,
  ImageSegmenter,
  MPMask,
} from '@mediapipe/tasks-vision'

/** 478 点人脸快照（所有 x 坐标已统一到水平镜像屏幕空间 0~1） */
export type FaceSnapshot = {
  cx: number
  cy: number
  width: number
  height: number
  radius: number
  landmarks: { x: number; y: number; z: number }[]
  timestampMs: number
}

/** 裁剪区域（镜像归一化坐标 0~1） */
export type PortraitCrop = {
  x: number
  y: number
  w: number
  h: number
}

/** 抓拍后的人像原始数据（透明抠像画布 + 64x64 3D 深度网格 + 抓拍时人脸快照） */
export type CapturedPortrait = {
  canvas: HTMLCanvasElement
  thumbnail: string
  depthGrid: Float32Array
  gridSize: number
  crop: PortraitCrop
  face: FaceSnapshot
}

const REMOTE_FACE_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task'
const REMOTE_SEG_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite'

const PORTRAIT_WIDTH = 280
const PORTRAIT_HEIGHT = 320
const DEPTH_GRID_SIZE = 64

const asset = (path: string) => new URL(import.meta.env.BASE_URL + path, location.href).href

/** 平滑阶跃函数 (0 ~ 1) */
function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-5, edge1 - edge0)))
  return t * t * (3 - 2 * t)
}

/** 双线性采样全画幅分割置信度图 */
function sampleMaskBilinear(
  values: Float32Array,
  mw: number,
  mh: number,
  u: number,
  v: number
): number {
  const gx = Math.max(0, Math.min(mw - 1, u * (mw - 1)))
  const gy = Math.max(0, Math.min(mh - 1, v * (mh - 1)))
  const x0 = Math.floor(gx)
  const y0 = Math.floor(gy)
  const x1 = Math.min(mw - 1, x0 + 1)
  const y1 = Math.min(mh - 1, y0 + 1)
  const tx = gx - x0
  const ty = gy - y0

  const v00 = values[y0 * mw + x0]
  const v10 = values[y0 * mw + x1]
  const v01 = values[y1 * mw + x0]
  const v11 = values[y1 * mw + x1]
  return (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty
}

/** 探测本地同源模型是否可用，否则回退远程模型地址 */
async function resolveModelUrl(localPath: string, remoteUrl: string): Promise<string> {
  const localUrl = asset(localPath)
  try {
    const res = await fetch(localUrl, { method: 'HEAD' })
    const ct = res.headers.get('content-type') || ''
    if (res.ok && !ct.includes('text/html')) return localUrl
  } catch {
    // 忽略本地探测失败并回退远程
  }
  return remoteUrl
}

/**
 * 人脸关键点追踪与按需前景抠图 / 3D 深度网格构建器：
 * - 常态低频 (~10.5Hz) 追踪人脸位置与 478 个 3D 关键点
 * - 双手出现或开启实时表情跟随后提频 (~25Hz) 追踪
 * - 仅在抓拍瞬间按需懒加载 ImageSegmenter 单帧抠除背景，并严格释放 MPMask
 */
export class FaceTracker {
  private faceLandmarker: FaceLandmarker | null = null
  private faceLoading: Promise<FaceLandmarker | null> | null = null
  private segmenter: ImageSegmenter | null = null
  private segLoading: Promise<ImageSegmenter | null> | null = null
  private segFailed = false

  private lastDetectMs = -1000
  private lastVideoTime = -1
  private lastValidFace: FaceSnapshot | null = null

  private mirrorCanvas: HTMLCanvasElement | null = null
  private mirrorCtx: CanvasRenderingContext2D | null = null

  /** 懒加载并预热 FaceLandmarker */
  async ensureFaceLandmarker(): Promise<FaceLandmarker | null> {
    if (this.faceLandmarker) return this.faceLandmarker
    if (this.faceLoading) return this.faceLoading

    this.faceLoading = (async () => {
      try {
        const { FilesetResolver, FaceLandmarker } = await import('@mediapipe/tasks-vision')
        const vision = await FilesetResolver.forVisionTasks(asset('vision/wasm'))
        const modelUrl = await resolveModelUrl('models/face_landmarker.task', REMOTE_FACE_MODEL_URL)
        const createWith = (assetPath: string, delegate: 'GPU' | 'CPU') =>
          FaceLandmarker.createFromOptions(vision, {
            baseOptions: { modelAssetPath: assetPath, delegate },
            runningMode: 'VIDEO',
            numFaces: 1,
            minFaceDetectionConfidence: 0.5,
            minFacePresenceConfidence: 0.5,
            minTrackingConfidence: 0.5,
          })

        try {
          this.faceLandmarker = await createWith(modelUrl, 'GPU')
        } catch {
          try {
            this.faceLandmarker = await createWith(modelUrl, 'CPU')
          } catch {
            if (modelUrl !== REMOTE_FACE_MODEL_URL) {
              this.faceLandmarker = await createWith(REMOTE_FACE_MODEL_URL, 'CPU')
            }
          }
        }
        return this.faceLandmarker
      } catch {
        return null
      } finally {
        this.faceLoading = null
      }
    })()

    return this.faceLoading
  }

  /** 按需懒加载 Selfie ImageSegmenter */
  private async ensureSegmenter(): Promise<ImageSegmenter | null> {
    if (this.segmenter) return this.segmenter
    if (this.segFailed) return null
    if (this.segLoading) return this.segLoading

    this.segLoading = (async () => {
      try {
        const { FilesetResolver, ImageSegmenter } = await import('@mediapipe/tasks-vision')
        const vision = await FilesetResolver.forVisionTasks(asset('vision/wasm'))
        const modelUrl = await resolveModelUrl('models/selfie_segmenter.tflite', REMOTE_SEG_MODEL_URL)
        const createWith = (assetPath: string, delegate: 'GPU' | 'CPU') =>
          ImageSegmenter.createFromOptions(vision, {
            baseOptions: { modelAssetPath: assetPath, delegate },
            runningMode: 'IMAGE',
            outputConfidenceMasks: true,
            outputCategoryMask: false,
          })

        try {
          this.segmenter = await createWith(modelUrl, 'GPU')
        } catch {
          try {
            this.segmenter = await createWith(modelUrl, 'CPU')
          } catch {
            if (modelUrl !== REMOTE_SEG_MODEL_URL) {
              this.segmenter = await createWith(REMOTE_SEG_MODEL_URL, 'CPU')
            }
          }
        }
        if (!this.segmenter) this.segFailed = true
        return this.segmenter
      } catch {
        this.segFailed = true
        return null
      } finally {
        this.segLoading = null
      }
    })()

    return this.segLoading
  }

  /** 节流检测当前视频帧人脸（坐标已水平镜像） */
  detect(video: HTMLVideoElement, nowMs: number, highFreq = false): FaceSnapshot | null {
    if (!this.faceLandmarker || video.readyState < 2) {
      return this.getCachedIfFresh(nowMs)
    }
    const intervalMs = highFreq ? 38 : 95
    if (nowMs - this.lastDetectMs < intervalMs || video.currentTime === this.lastVideoTime) {
      return this.getCachedIfFresh(nowMs)
    }

    this.lastDetectMs = nowMs
    this.lastVideoTime = video.currentTime

    let rawLandmarks: { x: number; y: number; z: number }[] | undefined
    try {
      const result = this.faceLandmarker.detectForVideo(video, nowMs)
      rawLandmarks = result.faceLandmarks?.[0]
    } catch {
      return this.getCachedIfFresh(nowMs)
    }

    if (!rawLandmarks || rawLandmarks.length < 468) {
      return this.getCachedIfFresh(nowMs)
    }

    const landmarks = new Array<{ x: number; y: number; z: number }>(rawLandmarks.length)
    let minX = 1, maxX = 0, minY = 1, maxY = 0
    for (let i = 0; i < rawLandmarks.length; i++) {
      const p = rawLandmarks[i]
      const mx = 1 - p.x
      const my = p.y
      landmarks[i] = { x: mx, y: my, z: p.z }
      if (mx < minX) minX = mx
      if (mx > maxX) maxX = mx
      if (my < minY) minY = my
      if (my > maxY) maxY = my
    }

    const nose = landmarks[1]
    const width = Math.max(0.05, maxX - minX)
    const height = Math.max(0.06, maxY - minY)
    const cx = nose ? nose.x * 0.45 + (minX + maxX) * 0.5 * 0.55 : (minX + maxX) * 0.5
    const cy = nose ? nose.y * 0.35 + (minY + maxY) * 0.5 * 0.65 : (minY + maxY) * 0.5
    const radius = Math.max(0.05, (width + height) * 0.32)

    this.lastValidFace = { cx, cy, width, height, radius, landmarks, timestampMs: nowMs }
    return this.lastValidFace
  }

  /** 短暂遮挡 750ms 内返回缓存，避免手指掠过导致充能中断 */
  private getCachedIfFresh(nowMs: number): FaceSnapshot | null {
    if (this.lastValidFace && nowMs - this.lastValidFace.timestampMs <= 750) {
      return this.lastValidFace
    }
    return null
  }

  /** 抓拍当前视频帧的人像区域，执行智能前景抠图与 64×64 面部 3D 深度插值 */
  async capturePortrait(video: HTMLVideoElement, face: FaceSnapshot): Promise<CapturedPortrait> {
    if (!this.mirrorCanvas) {
      this.mirrorCanvas = document.createElement('canvas')
      this.mirrorCtx = this.mirrorCanvas.getContext('2d')
    }
    const mirrorCanvas = this.mirrorCanvas
    const mirrorCtx = this.mirrorCtx
    if (!mirrorCtx) throw new Error('无法初始化人像镜像画布上下文')

    const vw = Math.max(1, video.videoWidth || 640)
    const vh = Math.max(1, video.videoHeight || 480)

    mirrorCanvas.width = vw
    mirrorCanvas.height = vh
    mirrorCtx.save()
    mirrorCtx.translate(vw, 0)
    mirrorCtx.scale(-1, 1)
    mirrorCtx.drawImage(video, 0, 0, vw, vh)
    mirrorCtx.restore()

    const cropW = Math.min(0.88, Math.max(0.22, face.width * 1.92))
    const cropH = Math.min(0.92, Math.max(0.26, face.height * 2.12))
    const rawCx = face.cx
    const rawCy = face.cy - face.height * 0.04
    const cropX = Math.max(0, Math.min(1 - cropW, rawCx - cropW * 0.5))
    const cropY = Math.max(0, Math.min(1 - cropH, rawCy - cropH * 0.5))

    const outCanvas = document.createElement('canvas')
    outCanvas.width = PORTRAIT_WIDTH
    outCanvas.height = PORTRAIT_HEIGHT
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true })
    if (!outCtx) throw new Error('无法创建人像抓拍画布')

    outCtx.clearRect(0, 0, PORTRAIT_WIDTH, PORTRAIT_HEIGHT)
    outCtx.drawImage(
      mirrorCanvas,
      cropX * vw,
      cropY * vh,
      cropW * vw,
      cropH * vh,
      0,
      0,
      PORTRAIT_WIDTH,
      PORTRAIT_HEIGHT
    )

    // 在完整镜像帧上执行前景分割，确保模型获得完整头肩与背景上下文
    const segMask = await this.extractPersonMask(mirrorCanvas)
    const imgData = outCtx.getImageData(0, 0, PORTRAIT_WIDTH, PORTRAIT_HEIGHT)
    const pixels = imgData.data

    const faceCenterU = Math.max(0.15, Math.min(0.85, (face.cx - cropX) / cropW))
    const faceCenterV = Math.max(0.15, Math.min(0.85, (face.cy - cropY) / cropH))
    const faceRadU = Math.max(0.18, (face.width / cropW) * 0.72)
    const faceRadV = Math.max(0.22, (face.height / cropH) * 0.78)

    for (let y = 0; y < PORTRAIT_HEIGHT; y++) {
      const ny = y / (PORTRAIT_HEIGHT - 1)
      const fullV = cropY + ny * cropH
      for (let x = 0; x < PORTRAIT_WIDTH; x++) {
        const nx = x / (PORTRAIT_WIDTH - 1)
        const fullU = cropX + nx * cropW
        const idx = (y * PORTRAIT_WIDTH + x) * 4

        let alphaFactor: number
        if (segMask) {
          const conf = sampleMaskBilinear(segMask.values, segMask.width, segMask.height, fullU, fullV)
          const fgConf = smoothstep(0.42, 0.78, conf)
          // 画框边缘仅保留轻度防硬切柔边，完整保留真实头肩轮廓，不硬切鹅蛋框
          const frameFade =
            (1 - smoothstep(0.86, 1.0, Math.abs(nx - 0.5) / 0.5)) *
            (1 - smoothstep(0.88, 1.0, Math.abs(ny - 0.5) / 0.5))
          alphaFactor = fgConf * frameFade
        } else {
          // 无分割器兜底：按实际人脸位置自适应头部椭圆 + 颈肩延展轮廓
          const headDist = Math.hypot((nx - faceCenterU) / faceRadU, (ny - faceCenterV) / faceRadV)
          const headMask = 1 - smoothstep(0.75, 1.18, headDist)
          const neckBias = ny > faceCenterV ? 1 - smoothstep(0.55, 1.15, Math.hypot((nx - faceCenterU) / (faceRadU * 1.35), (ny - (faceCenterV + faceRadV * 0.85)) / (faceRadV * 0.95))) : 0
          alphaFactor = Math.max(headMask, neckBias * 0.85)
        }
        pixels[idx + 3] = Math.round(pixels[idx + 3] * alphaFactor)
      }
    }
    outCtx.putImageData(imgData, 0, 0)

    const crop: PortraitCrop = { x: cropX, y: cropY, w: cropW, h: cropH }
    const depthGrid = this.buildDepthGrid(face, crop)

    // 生成居中方形缩略图供底部 Dock 与工坊预览展示
    const thumb = document.createElement('canvas')
    thumb.width = 128
    thumb.height = 128
    const tctx = thumb.getContext('2d')!
    tctx.fillStyle = '#070a14'
    tctx.fillRect(0, 0, 128, 128)
    const scale = Math.min(114 / PORTRAIT_WIDTH, 114 / PORTRAIT_HEIGHT)
    const dw = PORTRAIT_WIDTH * scale
    const dh = PORTRAIT_HEIGHT * scale
    tctx.drawImage(outCanvas, (128 - dw) * 0.5, (128 - dh) * 0.5, dw, dh)

    return {
      canvas: outCanvas,
      thumbnail: thumb.toDataURL('image/png'),
      depthGrid,
      gridSize: DEPTH_GRID_SIZE,
      crop,
      face: {
        ...face,
        landmarks: face.landmarks.map(p => ({ x: p.x, y: p.y, z: p.z })),
      },
    }
  }

  /** 单帧前景分割并立即释放 MPMask 底层内存 */
  private async extractPersonMask(
    portraitCanvas: HTMLCanvasElement
  ): Promise<{ values: Float32Array; width: number; height: number } | null> {
    const segmenter = await this.ensureSegmenter()
    if (!segmenter) return null

    let masks: MPMask[] = []
    try {
      const result = segmenter.segment(portraitCanvas)
      masks = result.confidenceMasks ?? []
      if (!masks.length) return null

      let chosenIdx = 0
      const buffers: Float32Array[] = []
      for (const mask of masks) {
        if (mask.hasFloat32Array()) {
          buffers.push(new Float32Array(mask.getAsFloat32Array()))
        } else if (mask.hasUint8Array()) {
          const u8 = mask.getAsUint8Array()
          const f32 = new Float32Array(u8.length)
          for (let i = 0; i < u8.length; i++) f32[i] = u8[i] / 255
          buffers.push(f32)
        } else {
          buffers.push(new Float32Array(0))
        }
      }

      if (masks.length >= 2) {
        let bestScore = -1
        for (let m = 0; m < masks.length; m++) {
          const buf = buffers[m]
          const mw = masks[m].width
          const mh = masks[m].height
          if (!buf.length || !mw || !mh) continue
          const score = buf[Math.floor(mh * 0.45) * mw + Math.floor(mw * 0.5)]
          if (score > bestScore) {
            bestScore = score
            chosenIdx = m
          }
        }
      }

      const chosen = masks[chosenIdx]
      const values = buffers[chosenIdx]
      if (!values?.length) return null
      return { values, width: chosen.width, height: chosen.height }
    } catch {
      return null
    } finally {
      for (const mask of masks) {
        try {
          mask.close()
        } catch {
          // 忽略已释放句柄
        }
      }
    }
  }

  /** 478 点高斯 RBF 插值生成 64×64 面部真实深度网格 */
  private buildDepthGrid(face: FaceSnapshot, crop: PortraitCrop): Float32Array {
    const N = DEPTH_GRID_SIZE
    const grid = new Float32Array(N * N)
    const pts = face.landmarks
    if (!pts.length) return grid

    let meanZ = 0
    let minZ = Infinity
    let maxZ = -Infinity
    const localPts = new Array<{ ux: number; uy: number; z: number }>(pts.length)
    for (let i = 0; i < pts.length; i++) {
      const ux = (pts[i].x - crop.x) / crop.w
      const uy = (pts[i].y - crop.y) / crop.h
      const pz = -pts[i].z
      meanZ += pz
      if (pz < minZ) minZ = pz
      if (pz > maxZ) maxZ = pz
      localPts[i] = { ux, uy, z: pz }
    }
    meanZ /= pts.length
    const spanZ = Math.max(0.02, maxZ - minZ)
    for (let i = 0; i < localPts.length; i++) {
      localPts[i].z = Math.max(-0.4, Math.min(0.68, ((localPts[i].z - meanZ) / spanZ) * 0.95 + 0.14))
    }

    const invTwoSigmaSq = 1 / (2 * 0.072 * 0.072)
    const faceCenterUx = (face.cx - crop.x) / crop.w
    const faceCenterUy = (face.cy - crop.y) / crop.h

    for (let gy = 0; gy < N; gy++) {
      const py = gy / (N - 1)
      for (let gx = 0; gx < N; gx++) {
        const px = gx / (N - 1)
        let weightSum = 0
        let depthSum = 0
        for (let i = 0; i < localPts.length; i += 2) {
          const lp = localPts[i]
          const dx = px - lp.ux
          const dy = py - lp.uy
          const d2 = dx * dx + dy * dy
          if (d2 > 0.045) continue
          const w = Math.exp(-d2 * invTwoSigmaSq)
          weightSum += w
          depthSum += w * lp.z
        }
        const radialDist = Math.hypot(px - faceCenterUx, py - faceCenterUy)
        const baseShellZ = Math.max(-0.55, -0.22 - radialDist * 0.35)
        if (weightSum > 0.05) {
          const meshZ = depthSum / weightSum
          const blend = Math.min(1, weightSum / 1.4)
          grid[gy * N + gx] = baseShellZ * (1 - blend) + meshZ * blend
        } else {
          grid[gy * N + gx] = baseShellZ
        }
      }
    }
    return grid
  }

  reset() {
    this.lastValidFace = null
    this.lastDetectMs = -1000
    this.lastVideoTime = -1
  }

  dispose() {
    this.reset()
    this.faceLandmarker?.close()
    this.faceLandmarker = null
    this.segmenter?.close()
    this.segmenter = null
  }
}
