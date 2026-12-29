import type { DiffusionFieldGeometry } from './diffusionField'

const SOR_OMEGA = 1.7
const MIN_ALPHA_FOR_COLOR = 0.002

export interface WebGLVideoCrop {
  sx: number
  sy: number
  sw: number
  sh: number
}

interface TextureTarget {
  texture: WebGLTexture
  framebuffer: WebGLFramebuffer
}

const FULLSCREEN_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 pos = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`

const INJECT_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uVideo;
uniform sampler2D uPrevState;
uniform vec4 uInnerRect;
uniform vec4 uVideoCrop;
uniform vec2 uGridSize;
uniform int uReset;
uniform int uOpenBoundary;

out vec4 fragColor;

bool isFixedCell(vec2 pos) {
  return pos.x >= uInnerRect.x && pos.x < uInnerRect.z &&
    pos.y >= uInnerRect.y && pos.y < uInnerRect.w;
}

vec3 sampleVideo(vec2 pos) {
  vec2 innerSize = max(uInnerRect.zw - uInnerRect.xy, vec2(0.001));
  vec2 innerUv = clamp((pos - uInnerRect.xy) / innerSize, 0.0, 1.0);
  vec2 videoUv = uVideoCrop.xy + innerUv * uVideoCrop.zw;
  return texture(uVideo, videoUv).rgb;
}

float fadeAlpha(vec2 pos, float dist) {
  float dOut = min(
    min(max(0.0, pos.x - 0.5), max(0.0, uGridSize.x - pos.x - 0.5)),
    min(max(0.0, pos.y - 0.5), max(0.0, uGridSize.y - pos.y - 0.5))
  );
  if (dist <= 0.0) return 1.0;
  if (dOut <= 0.0) return 0.0;
  float t = clamp(dist / (dist + dOut), 0.0, 1.0);
  return 1.0 - t * t * (3.0 - 2.0 * t);
}

void main() {
  vec2 pos = gl_FragCoord.xy;
  if (isFixedCell(pos)) {
    fragColor = vec4(sampleVideo(pos), 1.0);
    return;
  }

  if (uReset == 0) {
    fragColor = texelFetch(uPrevState, ivec2(pos), 0);
    return;
  }

  vec2 clampedPos = clamp(pos, uInnerRect.xy, uInnerRect.zw - vec2(0.001));
  vec3 color = sampleVideo(clampedPos);
  float alpha = uOpenBoundary == 1 ? 1.0 : fadeAlpha(pos, length(pos - clampedPos));
  fragColor = vec4(color * alpha, alpha);
}
`

const SOR_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uState;
uniform vec4 uInnerRect;
uniform vec3 uWeights;
uniform ivec2 uGridSize;
uniform float uOmega;
uniform int uParity;
uniform int uOpenBoundary;

out vec4 fragColor;

bool isFixedCell(vec2 pos) {
  return pos.x >= uInnerRect.x && pos.x < uInnerRect.z &&
    pos.y >= uInnerRect.y && pos.y < uInnerRect.w;
}

void main() {
  ivec2 coord = ivec2(gl_FragCoord.xy);
  vec4 current = texelFetch(uState, coord, 0);

  if (isFixedCell(gl_FragCoord.xy) || ((coord.x + coord.y) & 1) != uParity) {
    fragColor = current;
    return;
  }

  float wx = uWeights.x;
  float wy = uWeights.y;
  float lambda2 = uWeights.z;
  bool hasLeft = coord.x > 0;
  bool hasRight = coord.x < uGridSize.x - 1;
  bool hasDown = coord.y > 0;
  bool hasUp = coord.y < uGridSize.y - 1;

  vec4 neighborSum = vec4(0.0);
  if (hasLeft) neighborSum += texelFetch(uState, coord + ivec2(-1, 0), 0) * wx;
  if (hasRight) neighborSum += texelFetch(uState, coord + ivec2(1, 0), 0) * wx;
  if (hasDown) neighborSum += texelFetch(uState, coord + ivec2(0, -1), 0) * wy;
  if (hasUp) neighborSum += texelFetch(uState, coord + ivec2(0, 1), 0) * wy;

  float denom;
  if (uOpenBoundary == 1) {
    denom =
      (hasLeft ? wx : 0.0) +
      (hasRight ? wx : 0.0) +
      (hasDown ? wy : 0.0) +
      (hasUp ? wy : 0.0) +
      lambda2;
    if (denom <= 0.0) {
      fragColor = current;
      return;
    }
  } else {
    denom = 2.0 * wx + 2.0 * wy + lambda2;
  }

  vec4 target = neighborSum / denom;
  fragColor = current + uOmega * (target - current);
}
`

const BLEND_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uState;
uniform sampler2D uPrevDisplay;
uniform ivec2 uGridSize;
uniform float uBlend;
uniform float uFeatherCells;
uniform int uOpenBoundary;

out vec4 fragColor;

void main() {
  ivec2 coord = ivec2(gl_FragCoord.xy);
  vec4 state = texelFetch(uState, coord, 0);

  if (uOpenBoundary == 0 && uFeatherCells > 0.0) {
    float edge = float(
      min(min(coord.x, uGridSize.x - 1 - coord.x), min(coord.y, uGridSize.y - 1 - coord.y))
    );
    float t = clamp(edge / uFeatherCells, 0.0, 1.0);
    state *= t * t * (3.0 - 2.0 * t);
  }

  float alpha = clamp(state.a, 0.0, 1.0);
  vec4 clamped = vec4(clamp(state.rgb, vec3(0.0), vec3(alpha)), alpha);
  if (uBlend >= 1.0) {
    fragColor = clamped;
    return;
  }

  vec4 prev = texelFetch(uPrevDisplay, coord, 0);
  fragColor = mix(prev, clamped, uBlend);
}
`

const PRESENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;

uniform sampler2D uDisplay;

out vec4 fragColor;

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  vec4 premul = texelFetch(uDisplay, ivec2(gl_FragCoord.xy), 0);
  float alpha = clamp(premul.a, 0.0, 1.0);
  if (alpha <= 0.002) {
    fragColor = vec4(0.0);
    return;
  }

  vec3 rgb = clamp(premul.rgb / alpha, 0.0, 1.0);
  // 三角分布高通抖动（Interleaved Gradient Noise），抑制大面积暗部 8-bit 色带
  float dither = (ign(gl_FragCoord.xy) + ign(gl_FragCoord.xy + vec2(0.5, 0.5)) - 1.0) / 255.0;
  rgb = clamp(rgb + vec3(dither), 0.0, 1.0);
  float outAlpha = alpha < 1.0 ? clamp(alpha + dither * 0.5, 0.0, 1.0) : 1.0;
  fragColor = vec4(rgb * outAlpha, outAlpha);
}
`

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)
  if (!shader) throw new Error('Failed to create WebGL2 shader')
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || 'Unknown shader compile error'
    gl.deleteShader(shader)
    throw new Error(log)
  }
  return shader
}

function createProgram(
  gl: WebGL2RenderingContext,
  vertexShader: WebGLShader,
  fragmentSource: string,
): WebGLProgram {
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource)
  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(fragmentShader)
    throw new Error('Failed to create WebGL2 program')
  }
  gl.attachShader(program, vertexShader)
  gl.attachShader(program, fragmentShader)
  gl.linkProgram(program)
  gl.deleteShader(fragmentShader)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || 'Unknown program link error'
    gl.deleteProgram(program)
    throw new Error(log)
  }
  return program
}

function getUniform(
  gl: WebGL2RenderingContext,
  program: WebGLProgram,
  name: string,
): WebGLUniformLocation {
  const location = gl.getUniformLocation(program, name)
  if (!location) throw new Error(`Missing WebGL2 uniform: ${name}`)
  return location
}

function createRenderTarget(
  gl: WebGL2RenderingContext,
  width: number,
  height: number,
  useFloat: boolean,
): TextureTarget {
  const texture = gl.createTexture()
  const framebuffer = gl.createFramebuffer()
  if (!texture || !framebuffer) {
    if (texture) gl.deleteTexture(texture)
    if (framebuffer) gl.deleteFramebuffer(framebuffer)
    throw new Error('Failed to create WebGL2 render target')
  }

  gl.bindTexture(gl.TEXTURE_2D, texture)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    useFloat ? gl.RGBA16F : gl.RGBA8,
    width,
    height,
    0,
    gl.RGBA,
    useFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
    null,
  )

  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
  const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.bindTexture(gl.TEXTURE_2D, null)

  if (status !== gl.FRAMEBUFFER_COMPLETE) {
    gl.deleteFramebuffer(framebuffer)
    gl.deleteTexture(texture)
    throw new Error(`Incomplete WebGL2 framebuffer: 0x${status.toString(16)}`)
  }
  return { texture, framebuffer }
}

/**
 * 基于 WebGL2 Ping-Pong FBO 的屏蔽泊松/拉普拉斯扩散场求解器。
 * 全程在 GPU 完成视频纹理上传、红黑 SOR 迭代、时间平滑与防色带输出，
 * 避免每帧主线程 getImageData / putImageData 往返。
 */
export class WebGLDiffusionField {
  public readonly width: number
  public readonly height: number
  public readonly canvas: HTMLCanvasElement
  public readonly hasFixedPixels: boolean

  private readonly gl: WebGL2RenderingContext
  private readonly innerRect: readonly [number, number, number, number]
  private readonly cellWidth: number
  private readonly cellHeight: number
  private readonly openBoundary: boolean
  private readonly vao: WebGLVertexArrayObject
  private readonly videoTexture: WebGLTexture
  private readonly stateTargets: readonly [TextureTarget, TextureTarget]
  private readonly displayTargets: readonly [TextureTarget, TextureTarget]
  private readonly injectProgram: WebGLProgram
  private readonly sorProgram: WebGLProgram
  private readonly blendProgram: WebGLProgram
  private readonly presentProgram: WebGLProgram
  private readonly injectUniforms: {
    video: WebGLUniformLocation
    prevState: WebGLUniformLocation
    innerRect: WebGLUniformLocation
    videoCrop: WebGLUniformLocation
    gridSize: WebGLUniformLocation
    reset: WebGLUniformLocation
    openBoundary: WebGLUniformLocation
  }
  private readonly sorUniforms: {
    state: WebGLUniformLocation
    innerRect: WebGLUniformLocation
    weights: WebGLUniformLocation
    gridSize: WebGLUniformLocation
    omega: WebGLUniformLocation
    parity: WebGLUniformLocation
    openBoundary: WebGLUniformLocation
  }
  private readonly blendUniforms: {
    state: WebGLUniformLocation
    prevDisplay: WebGLUniformLocation
    gridSize: WebGLUniformLocation
    blend: WebGLUniformLocation
    featherCells: WebGLUniformLocation
    openBoundary: WebGLUniformLocation
  }
  private readonly presentUniforms: {
    display: WebGLUniformLocation
  }
  private readonly sampleBuffer: Uint8Array
  private readonly onContextLostHandler: (event: Event) => void
  private stateIndex = 0
  private displayIndex = 0
  private initialized = false
  private solutionReady = false
  private sampleDirty = true
  private contextLost = false
  private disposed = false

  constructor(geometry: DiffusionFieldGeometry, onContextLost?: () => void) {
    this.width = geometry.width
    this.height = geometry.height
    this.cellWidth = geometry.cellWidth
    this.cellHeight = geometry.cellHeight
    this.openBoundary = Boolean(geometry.openBoundary)

    let fixedCount = 0
    for (let y = 0; y < this.height; y++) {
      const cy = y + 0.5
      for (let x = 0; x < this.width; x++) {
        const cx = x + 0.5
        if (
          cx >= geometry.innerLeft &&
          cx < geometry.innerRight &&
          cy >= geometry.innerTop &&
          cy < geometry.innerBottom
        ) {
          fixedCount++
        }
      }
    }
    this.hasFixedPixels = fixedCount > 0

    // DOM 坐标 y 向下，WebGL 坐标 y 向上，统一映射到 WebGL 像素坐标
    this.innerRect = [
      geometry.innerLeft,
      this.height - geometry.innerBottom,
      geometry.innerRight,
      this.height - geometry.innerTop,
    ]

    const canvas = document.createElement('canvas')
    canvas.width = this.width
    canvas.height = this.height
    this.canvas = canvas

    this.onContextLostHandler = (event: Event) => {
      event.preventDefault()
      this.contextLost = true
      onContextLost?.()
    }
    canvas.addEventListener('webglcontextlost', this.onContextLostHandler)

    const gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
    })
    if (!gl) {
      canvas.removeEventListener('webglcontextlost', this.onContextLostHandler)
      canvas.width = 0
      canvas.height = 0
      throw new Error('WebGL2 context unavailable')
    }
    this.gl = gl

    const vao = gl.createVertexArray()
    const videoTexture = gl.createTexture()
    if (!vao || !videoTexture) {
      if (vao) gl.deleteVertexArray(vao)
      if (videoTexture) gl.deleteTexture(videoTexture)
      canvas.removeEventListener('webglcontextlost', this.onContextLostHandler)
      canvas.width = 0
      canvas.height = 0
      throw new Error('Failed to initialize WebGL2 buffers')
    }

    gl.bindTexture(gl.TEXTURE_2D, videoTexture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.bindTexture(gl.TEXTURE_2D, null)

    const useFloat = Boolean(gl.getExtension('EXT_color_buffer_float'))
    const createdTargets: TextureTarget[] = []
    const createdPrograms: WebGLProgram[] = []
    let vertexShader: WebGLShader | null = null

    try {
      const stateA = createRenderTarget(gl, this.width, this.height, useFloat)
      createdTargets.push(stateA)
      const stateB = createRenderTarget(gl, this.width, this.height, useFloat)
      createdTargets.push(stateB)
      const displayA = createRenderTarget(gl, this.width, this.height, useFloat)
      createdTargets.push(displayA)
      const displayB = createRenderTarget(gl, this.width, this.height, useFloat)
      createdTargets.push(displayB)

      vertexShader = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER)
      const injectProgram = createProgram(gl, vertexShader, INJECT_FRAGMENT_SHADER)
      createdPrograms.push(injectProgram)
      const sorProgram = createProgram(gl, vertexShader, SOR_FRAGMENT_SHADER)
      createdPrograms.push(sorProgram)
      const blendProgram = createProgram(gl, vertexShader, BLEND_FRAGMENT_SHADER)
      createdPrograms.push(blendProgram)
      const presentProgram = createProgram(gl, vertexShader, PRESENT_FRAGMENT_SHADER)
      createdPrograms.push(presentProgram)
      gl.deleteShader(vertexShader)
      vertexShader = null

      this.vao = vao
      this.videoTexture = videoTexture
      this.stateTargets = [stateA, stateB]
      this.displayTargets = [displayA, displayB]
      this.injectProgram = injectProgram
      this.sorProgram = sorProgram
      this.blendProgram = blendProgram
      this.presentProgram = presentProgram

      this.injectUniforms = {
        video: getUniform(gl, injectProgram, 'uVideo'),
        prevState: getUniform(gl, injectProgram, 'uPrevState'),
        innerRect: getUniform(gl, injectProgram, 'uInnerRect'),
        videoCrop: getUniform(gl, injectProgram, 'uVideoCrop'),
        gridSize: getUniform(gl, injectProgram, 'uGridSize'),
        reset: getUniform(gl, injectProgram, 'uReset'),
        openBoundary: getUniform(gl, injectProgram, 'uOpenBoundary'),
      }
      this.sorUniforms = {
        state: getUniform(gl, sorProgram, 'uState'),
        innerRect: getUniform(gl, sorProgram, 'uInnerRect'),
        weights: getUniform(gl, sorProgram, 'uWeights'),
        gridSize: getUniform(gl, sorProgram, 'uGridSize'),
        omega: getUniform(gl, sorProgram, 'uOmega'),
        parity: getUniform(gl, sorProgram, 'uParity'),
        openBoundary: getUniform(gl, sorProgram, 'uOpenBoundary'),
      }
      this.blendUniforms = {
        state: getUniform(gl, blendProgram, 'uState'),
        prevDisplay: getUniform(gl, blendProgram, 'uPrevDisplay'),
        gridSize: getUniform(gl, blendProgram, 'uGridSize'),
        blend: getUniform(gl, blendProgram, 'uBlend'),
        featherCells: getUniform(gl, blendProgram, 'uFeatherCells'),
        openBoundary: getUniform(gl, blendProgram, 'uOpenBoundary'),
      }
      this.presentUniforms = {
        display: getUniform(gl, presentProgram, 'uDisplay'),
      }
    } catch (error) {
      if (vertexShader) gl.deleteShader(vertexShader)
      for (const program of createdPrograms) gl.deleteProgram(program)
      for (const target of createdTargets) {
        gl.deleteFramebuffer(target.framebuffer)
        gl.deleteTexture(target.texture)
      }
      gl.deleteTexture(videoTexture)
      gl.deleteVertexArray(vao)
      canvas.removeEventListener('webglcontextlost', this.onContextLostHandler)
      canvas.width = 0
      canvas.height = 0
      throw error
    }

    this.sampleBuffer = new Uint8Array(this.width * this.height * 4)
  }

  public get hasSolution(): boolean {
    return this.solutionReady && !this.contextLost && !this.disposed
  }

  public get isContextLost(): boolean {
    return this.contextLost || this.gl.isContextLost()
  }

  public render(
    video: HTMLVideoElement,
    crop: WebGLVideoCrop,
    decayLengthPx: number,
    blend: number,
    force: boolean,
    iterations: number,
    featherCells: number,
    reset: boolean,
  ): void {
    if (this.disposed || this.isContextLost) throw new Error('WebGL2 diffusion field unavailable')

    const gl = this.gl
    const vw = video.videoWidth
    const vh = video.videoHeight
    if (!vw || !vh) return

    const shouldReset = reset || !this.initialized
    const cropU0 = crop.sx / vw
    const cropUSize = crop.sw / vw
    const cropV0 = 1 - (crop.sy + crop.sh) / vh
    const cropVSize = crop.sh / vh

    gl.disable(gl.BLEND)
    gl.viewport(0, 0, this.width, this.height)
    gl.bindVertexArray(this.vao)

    // 1. 直接上传视频帧到 GPU 纹理（UNPACK_FLIP_Y_WEBGL 使 uv.y=1 对应画面顶部）
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.videoTexture)
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)

    // 2. 边界注入（热启动或冷启动初始化）
    const prevState = this.stateTargets[this.stateIndex]
    const nextStateIndex = 1 - this.stateIndex
    const nextState = this.stateTargets[nextStateIndex]

    gl.bindFramebuffer(gl.FRAMEBUFFER, nextState.framebuffer)
    gl.useProgram(this.injectProgram)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, prevState.texture)
    gl.uniform1i(this.injectUniforms.video, 0)
    gl.uniform1i(this.injectUniforms.prevState, 1)
    gl.uniform4f(
      this.injectUniforms.innerRect,
      this.innerRect[0],
      this.innerRect[1],
      this.innerRect[2],
      this.innerRect[3],
    )
    gl.uniform4f(this.injectUniforms.videoCrop, cropU0, cropV0, cropUSize, cropVSize)
    gl.uniform2f(this.injectUniforms.gridSize, this.width, this.height)
    gl.uniform1i(this.injectUniforms.reset, shouldReset ? 1 : 0)
    gl.uniform1i(this.injectUniforms.openBoundary, this.openBoundary ? 1 : 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    this.stateIndex = nextStateIndex

    // 3. 红黑排序 Gauss-Seidel + SOR 迭代
    const wx = 1 / (this.cellWidth * this.cellWidth)
    const wy = 1 / (this.cellHeight * this.cellHeight)
    const lambda2 = decayLengthPx > 0 ? 1 / (decayLengthPx * decayLengthPx) : 0
    const totalIterations = Math.max(1, Math.min(64, Math.round(iterations)))

    gl.useProgram(this.sorProgram)
    gl.uniform1i(this.sorUniforms.state, 0)
    gl.uniform4f(
      this.sorUniforms.innerRect,
      this.innerRect[0],
      this.innerRect[1],
      this.innerRect[2],
      this.innerRect[3],
    )
    gl.uniform3f(this.sorUniforms.weights, wx, wy, lambda2)
    gl.uniform2i(this.sorUniforms.gridSize, this.width, this.height)
    gl.uniform1f(this.sorUniforms.omega, SOR_OMEGA)
    gl.uniform1i(this.sorUniforms.openBoundary, this.openBoundary ? 1 : 0)

    for (let i = 0; i < totalIterations; i++) {
      for (let parity = 0; parity < 2; parity++) {
        const readTarget = this.stateTargets[this.stateIndex]
        const writeIndex = 1 - this.stateIndex
        const writeTarget = this.stateTargets[writeIndex]
        gl.bindFramebuffer(gl.FRAMEBUFFER, writeTarget.framebuffer)
        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, readTarget.texture)
        gl.uniform1i(this.sorUniforms.parity, parity)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        this.stateIndex = writeIndex
      }
    }

    // 4. 边缘羽化、截断与帧间指数平滑
    const solvedState = this.stateTargets[this.stateIndex]
    const prevDisplay = this.displayTargets[this.displayIndex]
    const nextDisplayIndex = 1 - this.displayIndex
    const nextDisplay = this.displayTargets[nextDisplayIndex]
    const blendAmount = force || shouldReset || !this.solutionReady ? 1 : clamp(blend, 0, 1)

    gl.bindFramebuffer(gl.FRAMEBUFFER, nextDisplay.framebuffer)
    gl.useProgram(this.blendProgram)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, solvedState.texture)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, prevDisplay.texture)
    gl.uniform1i(this.blendUniforms.state, 0)
    gl.uniform1i(this.blendUniforms.prevDisplay, 1)
    gl.uniform2i(this.blendUniforms.gridSize, this.width, this.height)
    gl.uniform1f(this.blendUniforms.blend, blendAmount)
    gl.uniform1f(this.blendUniforms.featherCells, clamp(featherCells, 0, 4))
    gl.uniform1i(this.blendUniforms.openBoundary, this.openBoundary ? 1 : 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    this.displayIndex = nextDisplayIndex

    // 5. 预乘反除 + 抖动去色带输出到默认帧缓冲
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.useProgram(this.presentProgram)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, nextDisplay.texture)
    gl.uniform1i(this.presentUniforms.display, 0)
    gl.drawArrays(gl.TRIANGLES, 0, 3)

    gl.bindVertexArray(null)
    this.initialized = true
    this.solutionReady = true
    this.sampleDirty = true
  }

  /**
   * 仅在低频文字对比度采样（800ms 节流）时按需读回默认帧缓冲，避免每帧阻塞渲染管线。
   */
  public prepareSample(): boolean {
    if (!this.hasSolution) return false
    if (!this.sampleDirty) return true

    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, this.sampleBuffer)
    this.sampleDirty = false
    return true
  }

  /**
   * 按 DOM 归一化坐标 (u, v) 双线性采样当前显示场（v=0 对应顶部）。
   * 默认帧缓冲存储的是预乘 RGBA，插值后再除回 alpha 以匹配 CPU 版语义。
   */
  public sample(u: number, v: number): { r: number; g: number; b: number; alpha: number } {
    if (this.sampleDirty && !this.prepareSample()) return { r: 0, g: 0, b: 0, alpha: 0 }

    const fx = clamp(u * this.width - 0.5, 0, this.width - 1)
    const fy = clamp((1 - v) * this.height - 0.5, 0, this.height - 1)
    const x0 = Math.floor(fx)
    const y0 = Math.floor(fy)
    const x1 = Math.min(this.width - 1, x0 + 1)
    const y1 = Math.min(this.height - 1, y0 + 1)
    const tx = fx - x0
    const ty = fy - y0

    let r = 0
    let g = 0
    let b = 0
    let alpha = 0
    const accumulate = (x: number, y: number, weight: number) => {
      const base = (y * this.width + x) * 4
      r += weight * (this.sampleBuffer[base] / 255)
      g += weight * (this.sampleBuffer[base + 1] / 255)
      b += weight * (this.sampleBuffer[base + 2] / 255)
      alpha += weight * (this.sampleBuffer[base + 3] / 255)
    }
    accumulate(x0, y0, (1 - tx) * (1 - ty))
    accumulate(x1, y0, tx * (1 - ty))
    accumulate(x0, y1, (1 - tx) * ty)
    accumulate(x1, y1, tx * ty)

    if (alpha <= MIN_ALPHA_FOR_COLOR) return { r: 0, g: 0, b: 0, alpha: 0 }
    return {
      r: clamp(r / alpha, 0, 1),
      g: clamp(g / alpha, 0, 1),
      b: clamp(b / alpha, 0, 1),
      alpha: clamp(alpha, 0, 1),
    }
  }

  public dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.solutionReady = false
    this.canvas.removeEventListener('webglcontextlost', this.onContextLostHandler)

    const gl = this.gl
    if (!gl.isContextLost()) {
      for (const target of [...this.stateTargets, ...this.displayTargets]) {
        gl.deleteFramebuffer(target.framebuffer)
        gl.deleteTexture(target.texture)
      }
      gl.deleteTexture(this.videoTexture)
      gl.deleteProgram(this.injectProgram)
      gl.deleteProgram(this.sorProgram)
      gl.deleteProgram(this.blendProgram)
      gl.deleteProgram(this.presentProgram)
      gl.deleteVertexArray(this.vao)
    }

    this.canvas.width = 0
    this.canvas.height = 0
  }
}
