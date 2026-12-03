import {useCallback,useImperativeHandle,useLayoutEffect,useRef,useState,type Ref,type RefObject} from 'react'
import type {CameraStatus} from '../camera/tracker'
import type {FaceSnapshot} from '../camera/face-tracker'
import type {FacePointState} from '../gestures/face-point'
import {isTrackedHand,type Hand} from '../gestures/recognizer'

export type CameraFeedback={
  update:(hands:Hand[],face?:FaceSnapshot|null,facePoint?:FacePointState|null)=>void
  clear:()=>void
}
type Props={
  ref:Ref<CameraFeedback>
  video:RefObject<HTMLVideoElement|null>
  status:CameraStatus
  enabled:boolean
  paused:boolean
  /** 桌面端右侧工坊展开时平滑向左避让，避免与液态玻璃侧栏重叠 */
  shifted?:boolean
}

function handCorners(hand:Hand,width:number,height:number){
  let left=width,right=0,top=height,bottom=0
  for(const point of hand.points){
    const x=point.x*width,y=point.y*height
    left=Math.min(left,x);right=Math.max(right,x)
    top=Math.min(top,y);bottom=Math.max(bottom,y)
  }
  const pad=Math.min(width,height)*.035
  left=Math.max(0,left-pad);right=Math.min(width,right+pad)
  top=Math.max(0,top-pad);bottom=Math.min(height,bottom+pad)
  if(right<=left||bottom<=top)return ''
  const arm=Math.min((right-left)*.22,(bottom-top)*.22,pad*2)
  return [
    `M${left} ${top+arm}v${-arm}h${arm}`,`M${right-arm} ${top}h${arm}v${arm}`,
    `M${right} ${bottom-arm}v${arm}h${-arm}`,`M${left+arm} ${bottom}h${-arm}v${-arm}`
  ].join(' ')
}

/** 生成人脸锁定椭圆与充能弧路径（SVG 已有 scaleX(-1)，故将镜像 X 还原为 1 - x） */
function faceEllipsePath(cx:number,cy:number,rx:number,ry:number){
  return `M${cx-rx} ${cy}a${rx} ${ry} 0 1 0 ${rx*2} 0a${rx} ${ry} 0 1 0 ${-rx*2} 0`
}

function faceArcPath(cx:number,cy:number,rx:number,ry:number,progress:number){
  const p=Math.max(0,Math.min(.999,progress))
  if(p<.01)return ''
  const start=-Math.PI/2
  const end=start+p*Math.PI*2
  const x0=cx+Math.cos(start)*rx,y0=cy+Math.sin(start)*ry
  const x1=cx+Math.cos(end)*rx,y1=cy+Math.sin(end)*ry
  const large=p>.5?1:0
  return `M${x0} ${y0}A${rx} ${ry} 0 ${large} 1 ${x1} ${y1}`
}

export function CameraPreview({ref,video,status,enabled,paused,shifted=false}:Props){
  const overlay=useRef<SVGSVGElement>(null)
  const lastReadout=useRef('')
  const [readout,setReadout]=useState('')
  const [trackedState,setTrackedState]=useState<'none'|'hand'|'face'>('none')
  const visible=enabled&&(status==='loading'||status==='on')

  const clear=useCallback(()=>{
    for(const mark of overlay.current?.children??[])mark.removeAttribute('d')
    if(lastReadout.current!==''){lastReadout.current='';setReadout('');setTrackedState('none')}
  },[])

  useLayoutEffect(clear,[clear,visible,status,paused])

  useImperativeHandle(ref,()=>({
    clear,
    update(hands,face=null,facePoint=null){
      const svg=overlay.current,feed=video.current
      if(!visible||paused||status!=='on'||!svg||!feed?.videoWidth||!feed.videoHeight)return
      const width=feed.videoWidth,height=feed.videoHeight
      const frame=`0 0 ${width} ${height}`
      if(svg.getAttribute('viewBox')!==frame)svg.setAttribute('viewBox',frame)
      const tracked=hands.filter(isTrackedHand).slice(0,2)
      const children=svg.children
      // 0,1: 双手角框
      for(let i=0;i<2;i++){
        if(tracked[i])children[i]?.setAttribute('d',handCorners(tracked[i],width,height))
        else children[i]?.removeAttribute('d')
      }
      // 2: 粉金人脸锁定椭圆；3: 充能圆弧；4,5: 双指激光瞄准虚线
      if(face){
        const fx=(1-face.cx)*width,fy=face.cy*height
        const rx=face.width*width*.62,ry=face.height*height*.66
        children[2]?.setAttribute('d',faceEllipsePath(fx,fy,rx,ry))
        const prog=facePoint?.progress??0
        if(prog>.02)children[3]?.setAttribute('d',faceArcPath(fx,fy,rx*1.12,ry*1.12,prog))
        else children[3]?.removeAttribute('d')
        const tips=facePoint?.aimingTips??[]
        for(let i=0;i<2;i++){
          const tip=tips[i]
          if(tip&&facePoint?.active){
            const tx=(1-tip.x)*width,ty=tip.y*height
            children[4+i]?.setAttribute('d',`M${tx} ${ty}L${fx} ${fy}`)
          }else{
            children[4+i]?.removeAttribute('d')
          }
        }
      }else{
        for(let i=2;i<6;i++)children[i]?.removeAttribute('d')
      }

      const nextText=facePoint?.active
        ?`双手指脸蓄能 · ${Math.round(facePoint.progress*100)}%`
        :tracked.length>0
          ?`已识别 ${tracked.length} 只手${face?' · 人脸已锁定':''}`
          :face
            ?'人脸已锁定 · 双手指脸汇聚'
            :'未检测到手或人脸'
      const nextState=facePoint?.active?'face':(tracked.length>0||face)?'hand':'none'
      if(lastReadout.current!==nextText){
        lastReadout.current=nextText
        setReadout(nextText)
        setTrackedState(nextState)
      }
    }
  }),[clear,visible,paused,status,video])

  const label=status==='loading'?'正在加载识别模型':paused?'识别已暂停':readout||'正在检测手部与人脸'

  return <aside
    className={`camera-monitor${visible?' is-visible':''}${shifted?' is-shifted':''}`}
    aria-label="摄像头取景"
    aria-hidden={!visible}
  >
    <div className="camera-frame">
      <video ref={video} muted playsInline aria-label="镜像摄像头预览"/>
      <svg ref={overlay} aria-hidden="true">
        <path vectorEffect="non-scaling-stroke"/>
        <path vectorEffect="non-scaling-stroke"/>
        <path className="face-ring" vectorEffect="non-scaling-stroke"/>
        <path className="face-charge" vectorEffect="non-scaling-stroke"/>
        <path className="face-aim" vectorEffect="non-scaling-stroke"/>
        <path className="face-aim" vectorEffect="non-scaling-stroke"/>
      </svg>
    </div>
    <div className="camera-readout" data-tracked={status==='on'&&!paused&&trackedState!=='none'} data-face={trackedState==='face'} role="status"><i aria-hidden="true"/><span>{label}</span></div>
  </aside>
}
