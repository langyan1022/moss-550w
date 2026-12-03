/** One WebGL2 point draw for the shared six-tone Canvas2D radial-glow atlas. */
export function createInfinityGlowBatch(atlas) {
  if (!atlas) return null;
  let canvas = null;
  let gl = null;
  try {
    if (typeof OffscreenCanvas === 'function') {
      canvas = new OffscreenCanvas(1, 1);
      gl = canvas.getContext('webgl2', {
        alpha: true, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: true, preserveDrawingBuffer: true,
      });
    }
    if (!gl && typeof document !== 'undefined') {
      canvas = document.createElement('canvas');
      gl = canvas.getContext('webgl2', {
        alpha: true, antialias: false, depth: false, stencil: false,
        premultipliedAlpha: true, preserveDrawingBuffer: true,
      });
    }
    if (!gl) return null;

    const compile = (kind, source) => {
      const shader = gl.createShader(kind);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('glow shader');
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, `#version 300 es
      layout(location=0) in vec2 a_position;
      layout(location=1) in float a_size;
      layout(location=2) in float a_tile;
      layout(location=3) in float a_alpha;
      uniform vec2 u_css_size;
      uniform float u_dpr;
      out float v_tile;
      out float v_alpha;
      void main() {
        gl_Position = vec4(a_position.x * 2.0 / u_css_size.x - 1.0,
                           1.0 - a_position.y * 2.0 / u_css_size.y, 0.0, 1.0);
        gl_PointSize = a_size * u_dpr;
        v_tile = a_tile;
        v_alpha = a_alpha;
      }`);
    const fragment = compile(gl.FRAGMENT_SHADER, `#version 300 es
      precision highp float;
      in float v_tile;
      in float v_alpha;
      uniform sampler2D u_atlas;
      out vec4 frag;
      void main() {
        vec2 uv = (vec2(v_tile * 16.0, 0.0)
                   + gl_PointCoord * 16.0) / vec2(96.0, 16.0);
        vec4 glow = texture(u_atlas, uv);
        frag = vec4(glow.rgb, glow.a * v_alpha);
      }`);
    const program = gl.createProgram();
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('glow program');
    gl.useProgram(program);

    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, atlas);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(program, 'u_atlas'), 0);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    for (const [index, size, offset] of [[0, 2, 0], [1, 1, 8], [2, 1, 12], [3, 1, 16]]) {
      gl.enableVertexAttribArray(index);
      gl.vertexAttribPointer(index, size, gl.FLOAT, false, 24, offset);
    }
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    const cssSize = gl.getUniformLocation(program, 'u_css_size');
    const pixelRatio = gl.getUniformLocation(program, 'u_dpr');
    let capacity = 0;
    let lastWidth = 0, lastHeight = 0, lastDpr = 0;

    return {
      canvas,
      draw(data, count, cssWidth, cssHeight, dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1) {
        if (!(data instanceof Float32Array) || count < 0 || count * 6 > data.length || gl.isContextLost()) return false;
        const width = Math.max(1, Math.round(cssWidth * dpr));
        const height = Math.max(1, Math.round(cssHeight * dpr));
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
          gl.viewport(0, 0, width, height);
        }
        if (lastWidth !== cssWidth || lastHeight !== cssHeight || lastDpr !== dpr) {
          gl.uniform2f(cssSize, cssWidth, cssHeight);
          gl.uniform1f(pixelRatio, dpr);
          lastWidth = cssWidth; lastHeight = cssHeight; lastDpr = dpr;
        }
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (count) {
          gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
          if (data.byteLength > capacity) {
            gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW);
            capacity = data.byteLength;
          }
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * 6);
          gl.drawArrays(gl.POINTS, 0, count);
        }
        return true;
      },
    };
  } catch {
    return null;
  }
}
