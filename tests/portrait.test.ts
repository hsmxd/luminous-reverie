import test from 'node:test'
import assert from 'node:assert/strict'
import {
  FACE_POINT_COOLDOWN_MS,
  FACE_POINT_HOLD_MS,
  FacePointTrigger,
  isBothHandsPointingToFace,
} from '../src/gestures/face-point.ts'
import {
  buildFeatureWeightGrid,
  deformPortrait,
  samplePortrait,
} from '../src/studio/portrait.ts'
import type { Hand, Landmark } from '../src/gestures/recognizer.ts'
import type { FaceSnapshot } from '../src/camera/face-tracker.ts'

/** 构造一只指定食指方向（镜像空间）的手部 21 点 */
function makePointingHand(mirrorMcp: [number, number], mirrorTip: [number, number], curledOthers = true): Hand {
  const pts: Landmark[] = Array.from({ length: 21 }, () => ({ x: 1 - mirrorMcp[0], y: mirrorMcp[1] + 0.08, z: 0 }))
  // 手腕
  pts[0] = { x: 1 - mirrorMcp[0], y: mirrorMcp[1] + 0.12, z: 0 }
  // 食指 MCP(5), PIP(6), TIP(8)
  pts[5] = { x: 1 - mirrorMcp[0], y: mirrorMcp[1], z: 0 }
  pts[6] = {
    x: 1 - (mirrorMcp[0] + (mirrorTip[0] - mirrorMcp[0]) * 0.5),
    y: mirrorMcp[1] + (mirrorTip[1] - mirrorMcp[1]) * 0.5,
    z: 0,
  }
  pts[8] = { x: 1 - mirrorTip[0], y: mirrorTip[1], z: 0 }
  // 无名指(14,16)与小指(18,20)
  for (const [pip, tip] of [[14, 16], [18, 20]] as const) {
    pts[pip] = { x: pts[0].x, y: pts[0].y - 0.07, z: 0 }
    pts[tip] = curledOthers
      ? { x: pts[0].x, y: pts[0].y - 0.04, z: 0 }
      : { x: pts[0].x, y: pts[0].y - 0.14, z: 0 }
  }
  return { points: pts, score: 0.95 }
}

/** 构造合成 478 点人脸快照（镜像空间） */
function makeFace(cx = 0.5, cy = 0.45, width = 0.22, height = 0.28): FaceSnapshot {
  const landmarks: Landmark[] = Array.from({ length: 478 }, (_, i) => {
    const angle = (i / 478) * Math.PI * 2
    const r = 0.25 + 0.75 * ((i * 37) % 100) / 100
    return {
      x: cx + Math.cos(angle) * width * 0.5 * r,
      y: cy + Math.sin(angle) * height * 0.5 * r,
      z: -0.04 * (1 - r),
    }
  })
  // 鼻尖(1)、双眼(33,362)、嘴角(61,291)
  landmarks[1] = { x: cx, y: cy, z: -0.06 }
  landmarks[33] = { x: cx - width * 0.2, y: cy - height * 0.14, z: -0.02 }
  landmarks[362] = { x: cx + width * 0.2, y: cy - height * 0.14, z: -0.02 }
  landmarks[61] = { x: cx - width * 0.16, y: cy + height * 0.2, z: -0.03 }
  landmarks[291] = { x: cx + width * 0.16, y: cy + height * 0.2, z: -0.03 }
  return { cx, cy, width, height, radius: (width + height) * 0.32, landmarks, timestampMs: 100 }
}

test('双手指脸几何锥角检测：指向脸心命中，指向外侧或单手不命中', () => {
  const face = makeFace(0.5, 0.45)
  const leftIn = makePointingHand([0.2, 0.5], [0.32, 0.48])
  const rightIn = makePointingHand([0.8, 0.5], [0.68, 0.48])
  const hit = isBothHandsPointingToFace([leftIn, rightIn], face)
  assert.equal(hit.pointing, true)
  assert.equal(hit.tips.length, 2)

  // 单手不应触发
  assert.equal(isBothHandsPointingToFace([leftIn], face).pointing, false)

  // 手指指向脸部反方向不应触发
  const leftOut = makePointingHand([0.32, 0.48], [0.2, 0.5])
  assert.equal(isBothHandsPointingToFace([leftOut, rightIn], face).pointing, false)
})

test('双手指脸状态机：需保持 0.5s 触发一次，随后进入 2.5s 防重拍冷却', () => {
  const trigger = new FacePointTrigger()
  const face = makeFace(0.5, 0.45)
  const hands = [
    makePointingHand([0.2, 0.5], [0.32, 0.48]),
    makePointingHand([0.8, 0.5], [0.68, 0.48]),
  ]

  let state = trigger.update(hands, face, 1000)
  assert.equal(state.active, true)
  assert.equal(state.triggered, false)

  // 推进 300ms：蓄能中但未触发
  state = trigger.update(hands, face, 1150)
  state = trigger.update(hands, face, 1300)
  assert.equal(state.triggered, false)
  assert.ok(state.progress > 0.5 && state.progress < 1)

  // 累计满 500ms：触发一次
  state = trigger.update(hands, face, 1450)
  state = trigger.update(hands, face, 1000 + FACE_POINT_HOLD_MS + 10)
  assert.equal(state.triggered, true)

  // 冷却期内即使继续指脸也不重复触发
  const cooled = trigger.update(hands, face, 1000 + FACE_POINT_HOLD_MS + 500)
  assert.equal(cooled.cooling, true)
  assert.equal(cooled.triggered, false)

  // 超过 2.5s 冷却后恢复可蓄能
  const resumed = trigger.update(hands, face, 1000 + FACE_POINT_HOLD_MS + FACE_POINT_COOLDOWN_MS + 50)
  assert.equal(resumed.cooling, false)
  assert.equal(resumed.active, true)
})

test('五官 2× 重要性采样权重图与实时表情驱动形变正确性', () => {
  const face = makeFace(0.5, 0.48, 0.24, 0.3)
  const crop = { x: 0.22, y: 0.16, w: 0.56, h: 0.68 }
  const weights = buildFeatureWeightGrid(face, crop, 48)

  // 鼻尖 (0.5, 0.48) 对应的格点权重应显著高于 1.8
  const noseUx = (0.5 - crop.x) / crop.w
  const noseUy = (0.48 - crop.y) / crop.h
  const noseW = weights[Math.round(noseUy * 47) * 48 + Math.round(noseUx * 47)]
  assert.ok(noseW > 1.8, `期望五官核心权重 > 1.8，实际为 ${noseW}`)

  // 角落背景区权重应接近 1.0
  assert.ok(weights[0] < 1.05)

  // 构造暗光人像光栅并验证 samplePortrait + deformPortrait
  const width = 48, height = 56
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 6; y < height - 6; y++) {
    for (let x = 6; x < width - 6; x++) {
      const idx = (y * width + x) * 4
      data[idx] = 60
      data[idx + 1] = 52
      data[idx + 2] = 48
      data[idx + 3] = 255
    }
  }
  const depthGrid = new Float32Array(64 * 64).fill(0.25)
  const art = samplePortrait({ width, height, data }, depthGrid, 64, face, crop, 600, 0.7)
  assert.equal(art.kind, 'portrait')
  assert.ok(art.rig, '应生成 PortraitRig 绑定数据')
  assert.equal(art.xyz.length, 600 * 3)
  assert.ok(art.xyz.every(Number.isFinite))

  // 模拟用户微笑并轻微右转头：嘴角与鼻尖位移
  const movedFace = makeFace(0.53, 0.48, 0.24, 0.3)
  movedFace.landmarks[291] = { x: 0.53 + 0.06, y: 0.48 + 0.04, z: -0.05 }
  const deformed = deformPortrait(art.rig!, movedFace, 1.0)
  assert.equal(deformed.length, 600 * 3)
  assert.ok(deformed.every(Number.isFinite))

  let maxDelta = 0
  for (let i = 0; i < deformed.length; i++) {
    maxDelta = Math.max(maxDelta, Math.abs(deformed[i] - art.rig!.baseXyz[i]))
  }
  assert.ok(maxDelta > 0.01 && maxDelta < 1.5, `期望实时表情产生合理位移，实际 maxDelta=${maxDelta}`)
})
