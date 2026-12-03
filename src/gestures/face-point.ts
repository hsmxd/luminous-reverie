import type { Hand, Landmark } from './recognizer'
import type { FaceSnapshot } from '../camera/face-tracker'

const isValidHand = (hand: Hand) => hand.score >= 0.5 && hand.points.length === 21

export const FACE_POINT_HOLD_MS = 500
export const FACE_POINT_COOLDOWN_MS = 2500

export type FacePointState = {
  /** 当前是否处于双手指脸瞄准态 */
  active: boolean
  /** 0~1 充能进度 */
  progress: number
  /** 本帧是否刚充能完成触发抓拍 */
  triggered: boolean
  /** 处于防重拍冷却中 */
  cooling: boolean
  /** 双手食指尖的镜像归一化坐标（用于取景框激光瞄准线） */
  aimingTips: { x: number; y: number }[]
}

function dist2D(a: Landmark, b: Landmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function isFingerExtended(lm: Landmark[], tipIdx: number, pipIdx: number): boolean {
  const wrist = lm[0]
  return dist2D(lm[tipIdx], wrist) > dist2D(lm[pipIdx], wrist) * 1.14
}

/**
 * 判定双手是否同时用食指指向人脸：
 * - 两只手均需满足：食指伸直、无名指与小指弯曲
 * - 食指方向向量（MCP[5] -> TIP[8]）在镜像空间内指向人脸中心 face.(cx, cy)
 * - 远距 (<= 4.5R) 需 cos > 0.70，近距 (<= 1.5R) 放宽至 cos > 0.42
 */
export function isBothHandsPointingToFace(
  hands: Hand[],
  face: Pick<FaceSnapshot, 'cx' | 'cy' | 'radius'> | null
): { pointing: boolean; tips: { x: number; y: number }[] } {
  if (!face) return { pointing: false, tips: [] }
  const tracked = hands.filter(isValidHand).slice(0, 2)
  if (tracked.length < 2) return { pointing: false, tips: [] }

  const tips: { x: number; y: number }[] = []
  for (let i = 0; i < 2; i++) {
    const lm = tracked[i].points
    const indexUp = isFingerExtended(lm, 8, 6)
    const ringUp = isFingerExtended(lm, 16, 14)
    const pinkyUp = isFingerExtended(lm, 20, 18)
    if (!indexUp || ringUp || pinkyUp) {
      return { pointing: false, tips: [] }
    }

    // 统一映射至镜像坐标系 (1 - x, y)，与 FaceSnapshot 对齐
    const mcpX = 1 - lm[5].x
    const mcpY = lm[5].y
    const tipX = 1 - lm[8].x
    const tipY = lm[8].y

    const vx = tipX - mcpX
    const vy = tipY - mcpY
    const vLen = Math.hypot(vx, vy)
    if (vLen < 0.022) return { pointing: false, tips: [] }

    const ux = face.cx - tipX
    const uy = face.cy - tipY
    const uLen = Math.hypot(ux, uy)

    if (uLen >= 0.01) {
      const cos = (vx * ux + vy * uy) / (vLen * uLen)
      const hitCone =
        (uLen <= face.radius * 4.5 && cos > 0.7) ||
        (uLen <= face.radius * 1.5 && cos > 0.42)
      if (!hitCone) return { pointing: false, tips: [] }
    }

    tips.push({ x: tipX, y: tipY })
  }

  return { pointing: true, tips }
}

/**
 * 双手指脸 0.5s 蓄能与 2.5s 防重拍冷却状态机
 */
export class FacePointTrigger {
  private holdMs = 0
  private lastMs = -1
  private cooldownUntil = 0

  reset() {
    this.holdMs = 0
    this.lastMs = -1
    this.cooldownUntil = 0
  }

  /** 手动按钮抓拍后同样进入短冷却，避免立刻二次手势重拍 */
  markCaptured(nowMs: number) {
    this.holdMs = 0
    this.cooldownUntil = nowMs + FACE_POINT_COOLDOWN_MS
  }

  update(
    hands: Hand[],
    face: Pick<FaceSnapshot, 'cx' | 'cy' | 'radius'> | null,
    nowMs: number
  ): FacePointState {
    const dtMs = this.lastMs < 0 ? 0 : Math.max(0, Math.min(180, nowMs - this.lastMs))
    this.lastMs = nowMs

    const cooling = nowMs < this.cooldownUntil
    const { pointing, tips } = isBothHandsPointingToFace(hands, face)

    if (cooling || !pointing) {
      this.holdMs = Math.max(0, this.holdMs - dtMs * 1.8)
      return {
        active: false,
        progress: cooling ? 0 : Math.min(1, this.holdMs / FACE_POINT_HOLD_MS),
        triggered: false,
        cooling,
        aimingTips: [],
      }
    }

    this.holdMs = Math.min(FACE_POINT_HOLD_MS, this.holdMs + dtMs)
    const progress = Math.min(1, this.holdMs / FACE_POINT_HOLD_MS)
    if (this.holdMs >= FACE_POINT_HOLD_MS) {
      this.holdMs = 0
      this.cooldownUntil = nowMs + FACE_POINT_COOLDOWN_MS
      return {
        active: true,
        progress: 1,
        triggered: true,
        cooling: false,
        aimingTips: tips,
      }
    }

    return {
      active: true,
      progress,
      triggered: false,
      cooling: false,
      aimingTips: tips,
    }
  }
}
