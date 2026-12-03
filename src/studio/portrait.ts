import type { FaceSnapshot, PortraitCrop } from '../camera/face-tracker'
import type { Artwork, Raster } from './sampling'

/**
 * MediaPipe 478 点五官特征关键点索引：
 * 覆盖双眼、虹膜、双眉、鼻梁/鼻尖/鼻翼、外唇与内唇，用于 2× 重要性密度增强。
 */
export const FACIAL_FEATURE_INDICES = [
  // 左眼与虹膜
  33, 133, 159, 145, 160, 158, 153, 144, 468,
  // 右眼与虹膜
  362, 263, 386, 374, 385, 387, 380, 373, 473,
  // 左眉与右眉
  70, 63, 105, 66, 107, 300, 293, 334, 296, 336,
  // 鼻梁、鼻尖、鼻翼
  6, 197, 195, 5, 4, 1, 98, 327,
  // 上下唇与嘴角
  61, 185, 40, 39, 37, 0, 267, 269, 270, 409, 291,
  146, 91, 181, 84, 17, 314, 405, 321, 375, 13, 14,
] as const

/**
 * 精选 44 个实时表情驱动锚点（覆盖转头、眨眼、挑眉、微笑、张嘴与下颌轮廓）
 */
export const RIG_ANCHOR_INDICES = [
  // 眼睑上下与眼角（眨眼 / 眯眼）
  33, 133, 159, 145, 362, 263, 386, 374,
  // 双眉（挑眉 / 皱眉）
  70, 105, 107, 300, 334, 336,
  // 鼻梁与鼻翼（头部转动锚点）
  6, 1, 98, 327,
  // 嘴部（张嘴 / 微笑 / 抿嘴）
  61, 291, 0, 17, 13, 14, 37, 267, 84, 314,
  // 面部外轮廓与下颌（头部偏转 / 俯仰 / 颊部随动）
  10, 152, 234, 454, 127, 356, 58, 288, 172, 397, 150, 379, 109, 338, 116, 345,
] as const

/** 3D 粒子人像实时表情驱动绑定数据 */
export type PortraitRig = {
  /** 抓拍时的静态 3D 粒子基准坐标 */
  baseXyz: Float32Array
  /** 锚点数量 */
  anchorCount: number
  /** 抓拍时刻各锚点的镜像归一化坐标（3 * anchorCount） */
  baseAnchors: Float32Array
  /** 抓拍时刻人脸参考中心与尺寸，用于归一化位移幅度 */
  refCx: number
  refCy: number
  refWidth: number
  refHeight: number
  /** 像素坐标到三维世界坐标的映射尺度 */
  worldSpanX: number
  worldSpanY: number
  depthScale: number
  /** 每个粒子绑定的最近 3 个锚点索引（3 * count） */
  anchorIdx: Uint8Array
  /** 每个粒子对应 3 个锚点的归一化权重（3 * count） */
  anchorW: Float32Array
  /** 粒子受局部表情影响的程度（五官 1.0，头发/肩部柔和衰减至 0.25） */
  faceInfluence: Float32Array
  /** 平滑后的各锚点实时世界空间位移缓存（3 * anchorCount） */
  smoothDeltas: Float32Array
  /** 复用输出缓冲，避免每帧 GC */
  liveXyz: Float32Array
}

/** 采样 64×64 深度网格的双线性插值 */
function sampleDepthBilinear(grid: Float32Array, size: number, ux: number, uy: number): number {
  const gx = Math.max(0, Math.min(size - 1, ux * (size - 1)))
  const gy = Math.max(0, Math.min(size - 1, uy * (size - 1)))
  const x0 = Math.floor(gx)
  const y0 = Math.floor(gy)
  const x1 = Math.min(size - 1, x0 + 1)
  const y1 = Math.min(size - 1, y0 + 1)
  const tx = gx - x0
  const ty = gy - y0

  const z00 = grid[y0 * size + x0]
  const z10 = grid[y0 * size + x1]
  const z01 = grid[y1 * size + x0]
  const z11 = grid[y1 * size + x1]
  return (z00 * (1 - tx) + z10 * tx) * (1 - ty) + (z01 * (1 - tx) + z11 * tx) * ty
}

/** 构建 48×48 五官重要性权重场：五官核心区最高 2.15× 权重 */
export function buildFeatureWeightGrid(
  face: Pick<FaceSnapshot, 'landmarks'>,
  crop: PortraitCrop,
  gridSize = 48
): Float32Array {
  const map = new Float32Array(gridSize * gridSize)
  map.fill(1.0)
  const pts = face.landmarks
  if (!pts.length) return map

  const localFeatures: { ux: number; uy: number }[] = []
  for (const idx of FACIAL_FEATURE_INDICES) {
    const p = pts[idx]
    if (!p) continue
    localFeatures.push({
      ux: (p.x - crop.x) / crop.w,
      uy: (p.y - crop.y) / crop.h,
    })
  }
  if (!localFeatures.length) return map

  const sigma = 0.036
  const invTwoSigmaSq = 1 / (2 * sigma * sigma)
  for (let gy = 0; gy < gridSize; gy++) {
    const py = gy / (gridSize - 1)
    for (let gx = 0; gx < gridSize; gx++) {
      const px = gx / (gridSize - 1)
      let maxBoost = 0
      for (let i = 0; i < localFeatures.length; i++) {
        const dx = px - localFeatures[i].ux
        const dy = py - localFeatures[i].uy
        const d2 = dx * dx + dy * dy
        if (d2 > 0.012) continue
        const w = Math.exp(-d2 * invTwoSigmaSq)
        if (w > maxBoost) maxBoost = w
      }
      map[gy * gridSize + gx] = 1.0 + 1.15 * maxBoost
    }
  }
  return map
}

/**
 * 将抠像后的人像光栅 + 64×64 面部深度网格采样为高辨识度 3D 粒子人像，
 * 同时构建 44 锚点实时表情驱动绑定（PortraitRig）。
 */
export function samplePortrait(
  source: Raster,
  depthGrid: Float32Array,
  gridSize: number,
  face: FaceSnapshot,
  crop: PortraitCrop,
  count: number,
  depth = 0.72,
  thumbnail = '',
  title = '3D 粒子面容'
): Artwork {
  const { width, height, data } = source

  // 1. 计算前景平均亮度以执行暗光自适应 Gamma 提亮
  let lumaSum = 0
  let alphaSum = 0
  for (let i = 0; i < width * height; i++) {
    const a = data[i * 4 + 3] / 255
    if (a > 0.12) {
      const r = data[i * 4] / 255
      const g = data[i * 4 + 1] / 255
      const b = data[i * 4 + 2] / 255
      lumaSum += (r * 0.2126 + g * 0.7152 + b * 0.0722) * a
      alphaSum += a
    }
  }
  const meanLuma = alphaSum > 0 ? lumaSum / alphaSum : 0.5
  const gamma = meanLuma < 0.42 ? Math.max(0.72, Math.min(0.95, 0.72 + (meanLuma / 0.42) * 0.23)) : 1.0

  // 2. 构建五官 2× 重要性权重图
  const featGridSize = 48
  const featGrid = buildFeatureWeightGrid(face, crop, featGridSize)

  // 3. 沿 Morton 曲线构造累积权重分布，保证低粒子数前缀也完整覆盖人像
  const cumulative = new Float64Array(width * height)
  const pixels = new Uint32Array(width * height)
  let side = 1
  while (side < Math.max(width, height)) side *= 2
  const compact = (v: number) => {
    v &= 0x55555555
    v = (v | (v >>> 1)) & 0x33333333
    v = (v | (v >>> 2)) & 0x0f0f0f0f
    v = (v | (v >>> 4)) & 0x00ff00ff
    return (v | (v >>> 8)) & 0xffff
  }

  let left = width, right = -1, top = height, bottom = -1
  let totalWeight = 0
  let rawAlphaArea = 0
  let used = 0

  for (let cell = 0; cell < side * side; cell++) {
    const x = compact(cell)
    const y = compact(cell >>> 1)
    if (x >= width || y >= height) continue
    const idx = y * width + x
    const alpha = data[idx * 4 + 3] / 255
    if (alpha > 0.06) {
      const fx = Math.min(featGridSize - 1, Math.floor((x / Math.max(1, width - 1)) * featGridSize))
      const fy = Math.min(featGridSize - 1, Math.floor((y / Math.max(1, height - 1)) * featGridSize))
      const weight = alpha * featGrid[fy * featGridSize + fx]
      totalWeight += weight
      rawAlphaArea += alpha
      pixels[used] = idx
      cumulative[used++] = totalWeight
      if (x < left) left = x
      if (x > right) right = x
      if (y < top) top = y
      if (y > bottom) bottom = y
    }
  }

  if (!totalWeight) {
    throw new Error('未采集到有效人像像素，请调整光线或正对摄像头重试。')
  }

  const spanW = Math.max(1, right - left + 1)
  const spanH = Math.max(1, bottom - top + 1)
  const unit = Math.min(3.85 / spanW, 3.65 / spanH)
  const cx = (left + right + 1) * 0.5
  const cy = (top + bottom + 1) * 0.5
  const depthScale = 0.45 + depth * 1.15

  const xyz = new Float32Array(count * 3)
  const rgb = new Float32Array(count * 3)

  // 4. 准备实时表情驱动的 44 个锚点（裁剪框局部归一化坐标）
  const anchorCount = RIG_ANCHOR_INDICES.length
  const baseAnchors = new Float32Array(anchorCount * 3)
  const anchorLocalU = new Float32Array(anchorCount)
  const anchorLocalV = new Float32Array(anchorCount)
  for (let a = 0; a < anchorCount; a++) {
    const p = face.landmarks[RIG_ANCHOR_INDICES[a]] ?? { x: face.cx, y: face.cy, z: 0 }
    baseAnchors[a * 3] = p.x
    baseAnchors[a * 3 + 1] = p.y
    baseAnchors[a * 3 + 2] = p.z
    anchorLocalU[a] = (p.x - crop.x) / crop.w
    anchorLocalV[a] = (p.y - crop.y) / crop.h
  }

  const anchorIdx = new Uint8Array(count * 3)
  const anchorW = new Float32Array(count * 3)
  const faceInfluence = new Float32Array(count)
  const faceCenterU = (face.cx - crop.x) / crop.w
  const faceCenterV = (face.cy - crop.y) / crop.h
  const faceRadU = Math.max(0.14, (face.width / crop.w) * 0.62)
  const faceRadV = Math.max(0.16, (face.height / crop.h) * 0.62)

  let state = 0x735b0def
  const random = () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 4294967296
  }

  for (let i = 0; i < count; i++) {
    const target = ((0.5 + i * 0.6180339887498949) % 1) * totalWeight
    let lo = 0
    let hi = used - 1
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (cumulative[mid] > target) hi = mid
      else lo = mid + 1
    }

    const pixel = pixels[lo]
    const px = pixel % width
    const py = Math.floor(pixel / width)
    const p = pixel * 4
    const o = i * 3

    let r = data[p] / 255
    let g = data[p + 1] / 255
    let b = data[p + 2] / 255
    if (gamma < 0.999) {
      r = Math.pow(r, gamma)
      g = Math.pow(g, gamma)
      b = Math.pow(b, gamma)
    }

    const luma = r * 0.2126 + g * 0.7152 + b * 0.0722
    const jx = random()
    const jy = random()
    const ux = (px + jx) / width
    const uy = (py + jy) / height
    const meshZ = sampleDepthBilinear(depthGrid, gridSize, ux, uy)

    xyz[o] = (px + jx - cx) * unit
    xyz[o + 1] = (cy - py - jy) * unit
    xyz[o + 2] = depthScale * (0.85 * meshZ + 0.22 * (luma - 0.5) + (random() - 0.5) * 0.03)

    // 柔和防过曝色彩映射：兼容双层 Bloom，保留通透肤色与立体明暗
    rgb[o] = 0.03 + 0.89 * r
    rgb[o + 1] = 0.035 + 0.88 * g
    rgb[o + 2] = 0.05 + 0.88 * b

    // 查找最近的 3 个面部锚点并计算反距离权重
    let i0 = 0, i1 = 1, i2 = 2
    let d0 = Infinity, d1 = Infinity, d2 = Infinity
    for (let a = 0; a < anchorCount; a++) {
      const dx = ux - anchorLocalU[a]
      const dy = uy - anchorLocalV[a]
      const d2Cur = dx * dx + dy * dy
      if (d2Cur < d0) {
        d2 = d1; i2 = i1
        d1 = d0; i1 = i0
        d0 = d2Cur; i0 = a
      } else if (d2Cur < d1) {
        d2 = d1; i2 = i1
        d1 = d2Cur; i1 = a
      } else if (d2Cur < d2) {
        d2 = d2Cur; i2 = a
      }
    }

    const w0 = 1 / (d0 + 0.0008)
    const w1 = 1 / (d1 + 0.0008)
    const w2 = 1 / (d2 + 0.0008)
    const wSum = w0 + w1 + w2
    anchorIdx[o] = i0
    anchorIdx[o + 1] = i1
    anchorIdx[o + 2] = i2
    anchorW[o] = w0 / wSum
    anchorW[o + 1] = w1 / wSum
    anchorW[o + 2] = w2 / wSum

    // 面部核心区 1.0 精确随动，外围发丝与肩部柔和衰减至 0.28，避免拉扯失真
    const ellip = Math.hypot((ux - faceCenterU) / faceRadU, (uy - faceCenterV) / faceRadV)
    const t = Math.max(0, Math.min(1, (ellip - 0.85) / 0.85))
    faceInfluence[i] = 1 - 0.72 * (t * t * (3 - 2 * t))
  }

  const rig: PortraitRig = {
    baseXyz: new Float32Array(xyz),
    anchorCount,
    baseAnchors,
    refCx: face.cx,
    refCy: face.cy,
    refWidth: Math.max(0.06, face.width),
    refHeight: Math.max(0.08, face.height),
    worldSpanX: crop.w * width * unit,
    worldSpanY: crop.h * height * unit,
    depthScale,
    anchorIdx,
    anchorW,
    faceInfluence,
    smoothDeltas: new Float32Array(anchorCount * 3),
    liveXyz: new Float32Array(xyz),
  }

  return {
    xyz,
    rgb,
    area: rawAlphaArea * unit * unit,
    title,
    kind: 'portrait',
    thumbnail,
    rig,
  }
}

/**
 * 实时表情驱动核心步进函数：
 * 根据实时 478 点人脸快照计算 44 个锚点相对抓拍瞬间的 3D 位移，
 * 经平滑滤波后实时形变所有粒子，驱动数字分身随转头、眨眼、微笑和张嘴律动。
 */
export function deformPortrait(
  rig: PortraitRig,
  liveFace: FaceSnapshot,
  smoothing = 0.34
): Float32Array {
  const {
    baseXyz,
    anchorCount,
    baseAnchors,
    refCx,
    refCy,
    refWidth,
    refHeight,
    worldSpanX,
    worldSpanY,
    depthScale,
    anchorIdx,
    anchorW,
    faceInfluence,
    smoothDeltas,
    liveXyz,
  } = rig

  const pts = liveFace.landmarks
  if (pts.length < 468) return liveXyz

  // 计算头部整体平移与缩放归一化比例，防止人离镜头远近变化造成过度缩放
  const headDx = liveFace.cx - refCx
  const headDy = liveFace.cy - refCy
  const scaleNormX = refWidth / Math.max(0.06, liveFace.width)
  const scaleNormY = refHeight / Math.max(0.08, liveFace.height)
  const scaleNorm = Math.max(0.65, Math.min(1.45, (scaleNormX + scaleNormY) * 0.5))

  const clampD = (v: number, lim: number) => Math.max(-lim, Math.min(lim, v))

  for (let a = 0; a < anchorCount; a++) {
    const lm = pts[RIG_ANCHOR_INDICES[a]]
    if (!lm) continue
    const o = a * 3
    const bx = baseAnchors[o]
    const by = baseAnchors[o + 1]
    const bz = baseAnchors[o + 2]

    // 局部表情位移（扣除整体平移并按脸宽归一化）+ 柔和头部跟随
    const relX = (lm.x - liveFace.cx) * scaleNorm - (bx - refCx)
    const relY = (lm.y - liveFace.cy) * scaleNorm - (by - refCy)
    const relZ = (lm.z - bz) * scaleNorm

    const targetDx = clampD((relX * 1.18 + headDx * 0.42) * worldSpanX, 1.05)
    const targetDy = clampD(-(relY * 1.24 + headDy * 0.42) * worldSpanY, 1.05)
    const targetDz = clampD(-relZ * depthScale * 2.1, 0.72)

    smoothDeltas[o] += (targetDx - smoothDeltas[o]) * smoothing
    smoothDeltas[o + 1] += (targetDy - smoothDeltas[o + 1]) * smoothing
    smoothDeltas[o + 2] += (targetDz - smoothDeltas[o + 2]) * smoothing
  }

  const count = faceInfluence.length
  for (let i = 0; i < count; i++) {
    const o = i * 3
    const inf = faceInfluence[i]
    const a0 = anchorIdx[o] * 3
    const a1 = anchorIdx[o + 1] * 3
    const a2 = anchorIdx[o + 2] * 3
    const w0 = anchorW[o]
    const w1 = anchorW[o + 1]
    const w2 = anchorW[o + 2]

    liveXyz[o] =
      baseXyz[o] + (smoothDeltas[a0] * w0 + smoothDeltas[a1] * w1 + smoothDeltas[a2] * w2) * inf
    liveXyz[o + 1] =
      baseXyz[o + 1] +
      (smoothDeltas[a0 + 1] * w0 + smoothDeltas[a1 + 1] * w1 + smoothDeltas[a2 + 1] * w2) * inf
    liveXyz[o + 2] =
      baseXyz[o + 2] +
      (smoothDeltas[a0 + 2] * w0 + smoothDeltas[a1 + 2] * w1 + smoothDeltas[a2 + 2] * w2) * inf
  }

  return liveXyz
}
