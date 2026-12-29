// ClipLab runtime adapted for Paperclip; geometry/animation model remain upstream.
// See PROVENANCE.md and LICENSE.
import { CharacterRenderer } from './renderer.js'
import { sampleDefinition, animationDuration, faceLayers, mixFaceLayers, mixPose, type Sample, type Definition } from './model.js'
import { centeredGaze, easeGaze, pointerGaze } from './gaze.js'
export interface CharacterOptions {
  animation?: string; followCursor?: boolean; followRotation?: boolean;
  trackingRegion?: HTMLElement; trackingScope?: 'region' | 'page'; displaySize?: number;
  sampleModifier?: (sample: Sample, elapsed: number) => Sample;
  onComplete?: () => void; onError?: () => void;
}

/** One renderer; no frame callbacks or pointer listeners while hidden. */
export function createCharacter(target: HTMLElement, definition: Definition, options: CharacterOptions = {}) {
  const canvas = document.createElement('canvas')
  canvas.style.cssText = 'display:block;width:100%;height:100%;touch-action:pan-y;'
  canvas.setAttribute('aria-hidden', 'true')
  const renderer = new CharacterRenderer(canvas, { width: target.clientWidth || 256, height: target.clientHeight || 256, displaySize: options.displaySize, framing: 'character' })
  target.appendChild(canvas)
  let animation = options.animation ?? 'idle', elapsed = 0, last = 0, raf = 0
  let visible = false, destroyed = false, playing = true, tracking = false
  let gaze = centeredGaze(), goal = centeredGaze()
  const region = options.trackingScope === 'page' ? target.ownerDocument.documentElement : options.trackingRegion ?? target
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const coarse = window.matchMedia('(pointer: coarse)')
  const canRun = () => !destroyed && visible && !document.hidden && !reduced.matches
  let transition: { from: Sample; seconds: number } | undefined
  let sampleModifier = options.sampleModifier
  function currentSample(): Sample {
    const next = sampleDefinition(definition, animation, elapsed)
    let resolved: Sample
    if (!transition) {
      resolved = next
    } else if (elapsed >= transition.seconds || reduced.matches) {
      transition = undefined
      resolved = next
    } else {
      const { from, seconds } = transition
      const progress = elapsed / seconds
      const t = progress * progress * (3 - 2 * progress)
      resolved = {
        ...next,
        pose: mixPose(from.pose, next.pose, t),
        faceLayers: mixFaceLayers(from.faceLayers ?? faceLayers(from.pose), next.faceLayers ?? faceLayers(next.pose), t),
        blink: from.blink + (next.blink - from.blink) * t,
        bob: from.bob + (next.bob - from.bob) * t,
        breathe: from.breathe + (next.breathe - from.breathe) * t,
      }
    }
    return sampleModifier && !reduced.matches ? sampleModifier(resolved, elapsed) : resolved
  }
  const render = () => renderer.render({ ...definition.character, followCursor: options.followCursor !== false, followRotation: options.followRotation !== false }, currentSample(), { cursor: gaze, reducedMotion: reduced.matches }, gaze)
  const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') goal = pointerGaze(event, target.getBoundingClientRect()) }
  const leave = () => { goal = centeredGaze() }
  function track(enabled: boolean) {
    if (tracking === enabled) return
    tracking = enabled
    if (enabled) { region.addEventListener('pointermove', pointer, { passive: true }); region.addEventListener('pointerleave', leave) }
    else { region.removeEventListener('pointermove', pointer); region.removeEventListener('pointerleave', leave); goal = centeredGaze() }
  }
  function sync() {
    cancelAnimationFrame(raf); raf = 0
    track(canRun() && !coarse.matches && (options.followCursor !== false || options.followRotation !== false))
    if (canRun() && playing) { last = performance.now(); raf = requestAnimationFrame(frame) }
  }
  function frame(now: number) {
    if (!canRun()) { sync(); return }
    const seconds = Math.min((now - last) / 1000, .1); last = now
    elapsed += seconds; gaze = easeGaze(gaze, goal, seconds, false)
    try { render() } catch { playing = false; sync(); options.onError?.(); return }
    const selected = definition.animations.find(a => a.id === animation)
    if (selected && !selected.loop && elapsed * definition.character.speed >= animationDuration(selected)) {
      animation = 'idle'; elapsed = 0; options.onComplete?.()
    }
    raf = requestAnimationFrame(frame)
  }
  function renderSafely() {
    if (destroyed) return
    try { render() } catch { playing = false; sync(); options.onError?.() }
  }
  // Both observers are constructed inside the guarded block below: the renderer
  // and its canvas already exist by then, so a missing observer must release
  // them through destroy() rather than leak a WebGL context behind a fallback.
  let resize: ResizeObserver | null = null, intersection: IntersectionObserver | null = null
  const contextLost = (event: Event) => { event.preventDefault(); playing = false; sync(); options.onError?.() }
  function destroy() {
    if (destroyed) return
    destroyed = true; sync(); resize?.disconnect(); intersection?.disconnect()
    document.removeEventListener('visibilitychange', sync); reduced.removeEventListener('change', sync); coarse.removeEventListener('change', sync)
    canvas.removeEventListener('webglcontextlost', contextLost); renderer.dispose(); canvas.remove()
  }
  try {
    resize = new ResizeObserver(() => {
      try { renderer.resize(target.clientWidth || 256, target.clientHeight || 256, options.displaySize); if (visible) renderSafely() }
      catch { playing = false; sync(); options.onError?.() }
    })
    intersection = new IntersectionObserver(entries => { visible = entries[0]?.isIntersecting ?? false; sync() })
    resize.observe(target); intersection.observe(target)
    document.addEventListener('visibilitychange', sync); reduced.addEventListener('change', sync); coarse.addEventListener('change', sync)
    canvas.addEventListener('webglcontextlost', contextLost)
    render()
  } catch (error) { destroy(); throw error }

  return {
    setAnimation(id: string, transitionSeconds = 0) {
      if (animation === id) return
      transition = transitionSeconds > 0 && playing && canRun()
        ? { from: currentSample(), seconds: transitionSeconds }
        : undefined
      animation = id; elapsed = 0; renderSafely()
    },
    setDefinition(value: Definition) { definition = value; renderSafely() },
    setSampleModifier(modifier?: (sample: Sample, elapsed: number) => Sample) { sampleModifier = modifier; renderSafely() },
    seek(seconds: number) { elapsed = Math.max(0, seconds); renderSafely() },
    pause() { playing = false; sync() },
    play() { playing = true; sync() },
    destroy,

  }
}
