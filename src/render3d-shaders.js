// src/render3d-shaders.js — GLSL for the three.js renderer: Gerstner ocean, sky dome with fbm
// clouds, water-surface decals (wake, foam rings, lightning glow) and the screen overlay.
// The wave sum here must match waveAt() in src/render3d.js (the ship rides on it).

'use strict';

const NOISE = /* glsl */ `
float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash12(i), hash12(i + vec2(1.0, 0.0)), u.x),
               mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm3(vec2 p) {
    float s = 0.0; float a = 0.5;
    for (int i = 0; i < 3; i++) { s += a * vnoise(p); p = p * 2.03 + vec2(1.7, 9.2); a *= 0.5; }
    return s;
}
float fbm5(vec2 p) {
    float s = 0.0; float a = 0.5;
    for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.02 + vec2(5.1, 1.3); a *= 0.5; }
    return s;
}
`;

const WAVES = /* glsl */ `
uniform vec4 uWaves[6];   // dir.x, dir.z, k, amplitude weight
uniform float uAmp;
uniform float uChop;
uniform float uTime;
uniform float uSeaLevel;   // whole-sea rise/fall (the ending follows the player's chest)
// Gerstner sum at undisplaced point p (world xz); dist = distance to the camera (far and short
// waves fade out so the coarse far grid does not alias).
void gerstner(vec2 p, float dist, out vec3 disp, out vec3 nrm) {
    disp = vec3(0.0);
    nrm = vec3(0.0, 1.0, 0.0);
    float farFade = 1.0 - smoothstep(220.0, 650.0, dist);
    for (int i = 0; i < 6; i++) {
        vec4 w = uWaves[i];
        float k = w.z;
        float L = 6.2831853 / k;
        float A = uAmp * w.w * farFade * (1.0 - smoothstep(10.0 * L, 22.0 * L, dist));
        float c = sqrt(9.8 / k);
        float th = k * (dot(w.xy, p) - c * uTime);
        float C = cos(th);
        float S = sin(th);
        disp.x += uChop * A * w.x * C;
        disp.z += uChop * A * w.y * C;
        disp.y += A * S;
        nrm.x -= w.x * k * A * C;
        nrm.z -= w.y * k * A * C;
        nrm.y -= uChop * k * A * S;
    }
    disp.y += uSeaLevel;
    nrm = normalize(nrm);
}
`;

const FOG = /* glsl */ `
uniform vec3 uFogColor;
uniform float uFogDensity;
vec3 applyFog(vec3 col, float dist) {
    float f = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    return mix(col, uFogColor, clamp(f, 0.0, 1.0));
}
`;

const OCEAN_VERT = /* glsl */ `
${WAVES}
varying vec3 vWorld;
varying vec3 vNormal;
varying float vHeight;
varying float vDist;
void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    float dist = length(wp.xz - cameraPosition.xz);
    vec3 d; vec3 n;
    gerstner(wp.xz, dist, d, n);
    wp.xyz += d;
    vWorld = wp.xyz;
    vNormal = n;
    vHeight = d.y;
    vDist = length(wp.xyz - cameraPosition);
    gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const OCEAN_FRAG = /* glsl */ `
${NOISE}
${FOG}
uniform float uTime;
uniform float uAmp;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunStrength;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uDeep;
uniform vec3 uShallow;
uniform float uFoam;
uniform float uRough;
uniform float uFlash;
varying vec3 vWorld;
varying vec3 vNormal;
varying float vHeight;
varying float vDist;
void main() {
    vec3 V = normalize(cameraPosition - vWorld);
    // Small-scale ripples: finite differences of moving noise.
    vec2 p = vWorld.xz * 0.32 + vec2(uTime * 0.35, uTime * 0.22);
    float e = 0.2;
    float h0 = fbm3(p);
    float hx = fbm3(p + vec2(e, 0.0));
    float hz = fbm3(p + vec2(0.0, e));
    vec2 q = vWorld.xz * 1.1 - vec2(uTime * 0.6, uTime * 0.1);
    float g0 = vnoise(q);
    float gx = vnoise(q + vec2(e, 0.0));
    float gz = vnoise(q + vec2(0.0, e));
    float detailFade = 1.0 - smoothstep(25.0, 220.0, vDist);
    vec3 detail = vec3(-(hx - h0) / e - 0.35 * (gx - g0) / e, 0.0, -(hz - h0) / e - 0.35 * (gz - g0) / e);
    vec3 N = normalize(normalize(vNormal) + detail * 0.22 * uRough * detailFade);

    float ndv = max(dot(N, V), 0.0);
    float fres = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
    vec3 R = reflect(-V, N);
    R.y = abs(R.y);
    vec3 sky = mix(uHorizon, uZenith, smoothstep(0.0, 0.55, R.y));
    float rs = max(dot(R, uSunDir), 0.0);
    vec3 sun = uSunColor * (pow(rs, 320.0) * 9.0 + pow(rs, 24.0) * 0.35) * uSunStrength;

    float lit = 0.35 + 0.65 * clamp(dot(N, uSunDir) * 0.5 + 0.5, 0.0, 1.0);
    float rise = clamp(vHeight / (uAmp * 1.7 + 0.15) * 0.5 + 0.45, 0.0, 1.0);
    vec3 body = mix(uDeep, uShallow, rise * rise) * lit;
    // Light through thin crests (subsurface look).
    body += uShallow * 0.6 * pow(rise, 4.0) * (0.4 + 0.6 * pow(max(dot(-V, uSunDir), 0.0), 2.0));
    vec3 col = mix(body, sky, fres * 0.85) + sun;

    float crest = smoothstep(0.62, 1.05, vHeight / (uAmp * 1.5 + 0.05));
    float fn = fbm3(vWorld.xz * 0.9 + vec2(uTime * 0.25, -uTime * 0.1));
    float streak = smoothstep(0.62, 0.82, fbm3(vWorld.xz * vec2(0.09, 0.35) + uTime * 0.05));
    float foam = crest * smoothstep(0.4, 0.65, fn) + 0.35 * uFoam * streak * smoothstep(0.4, 0.8, fn);
    foam = clamp(foam * uFoam, 0.0, 1.0) * (1.0 - 0.75 * smoothstep(60.0, 260.0, vDist));
    vec3 foamCol = mix(vec3(0.55, 0.6, 0.64), vec3(0.95, 0.97, 0.98), clamp(uSunStrength, 0.0, 1.0));
    col = mix(col, foamCol, foam);

    col += uFlash * vec3(0.45, 0.5, 0.6) * (0.4 + 0.6 * fres);
    col = applyFog(col, vDist);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
`;

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
    vDir = position;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * wp;
    gl_Position.z = gl_Position.w; // always at the far plane
}
`;

const SKY_FRAG = /* glsl */ `
${NOISE}
uniform float uTime;
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uCloudDark;
uniform vec3 uCloudLight;
uniform float uCover;
uniform float uCloudSpeed;
uniform float uWindX;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunDisc;
uniform float uFlash;
varying vec3 vDir;
void main() {
    vec3 d = normalize(vDir);
    float y = d.y;
    vec3 col = mix(uHorizon, uZenith, pow(smoothstep(-0.02, 0.7, y), 0.75));
    float sd = max(dot(d, uSunDir), 0.0);
    col += uSunColor * (pow(sd, 5.0) * 0.22 + pow(sd, 60.0) * 0.6) * uSunDisc;
    if (y > -0.02) {
        float yy = max(y, 0.0);
        vec2 uv = d.xz / (yy + 0.1) * 0.9;
        vec2 drift = vec2(uWindX * 0.5, -1.0) * uTime * uCloudSpeed;
        float n = fbm5(uv + drift);
        float n2 = fbm5(uv * 2.3 - drift * 1.6 + 3.7);
        float shape = n * 0.8 + n2 * 0.35;
        float c = smoothstep(1.02 - uCover, 1.25 - uCover, shape);
        float thick = smoothstep(0.35, 1.0, shape);
        vec3 cc = mix(uCloudLight, uCloudDark, thick);
        cc += uSunColor * pow(sd, 3.0) * 0.35 * uSunDisc * (1.0 - thick);
        float fade = smoothstep(-0.02, 0.18, y);
        col = mix(col, cc, c * fade);
        col += uFlash * vec3(0.75, 0.8, 0.95) * (0.3 + 0.7 * c) * fade;
    }
    col += uSunColor * smoothstep(0.99935, 0.99965, sd) * uSunDisc * 6.0;
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
`;

// Flat things lying on the water (wake, foam rings, lightning glow): displaced by the waves.
const DECAL_VERT = /* glsl */ `
${WAVES}
uniform float uLift;
varying vec2 vUv;
varying float vDist;
varying vec3 vWorld;
void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    float dist = length(wp.xz - cameraPosition.xz);
    vec3 d; vec3 n;
    gerstner(wp.xz, dist, d, n);
    wp.y = d.y + uLift;
    wp.xz += d.xz;
    vWorld = wp.xyz;
    vDist = length(wp.xyz - cameraPosition);
    gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

// uMode 0: wake (uv.y = along, 0 at the ship), 1: foam ring (uv from RingGeometry), 2: glow disc,
// 3: calm lane.
const DECAL_FRAG = /* glsl */ `
${NOISE}
${FOG}
uniform float uTime;
uniform int uMode;
uniform vec3 uColor;
uniform float uOpacity;
varying vec2 vUv;
varying float vDist;
varying vec3 vWorld;
void main() {
    float a = 0.0;
    if (uMode == 0) {
        float along = vUv.y;
        float across = abs(vUv.x - 0.5) * 2.0;
        float n = fbm3(vWorld.xz * vec2(0.9, 0.4) + vec2(0.0, uTime * 0.3));
        float side = exp(-pow((across - 0.72) / 0.16, 2.0));
        float centre = exp(-pow(across / 0.28, 2.0)) * (1.0 - along) * 0.7;
        a = (side + centre) * smoothstep(0.38, 0.72, n) * pow(1.0 - along, 1.3);
    } else if (uMode == 1) {
        vec2 c = vUv - 0.5;
        float r = length(c) * 2.0;
        float n = fbm3(vWorld.xz * 0.8 + vec2(uTime * 0.5, uTime * 0.3));
        a = smoothstep(1.0, 0.45, r) * smoothstep(0.3, 0.7, n + 0.35 * (1.0 - r));
    } else if (uMode == 3) {
        // Calm lane: a soft band of light on the water ahead (uv.y = along, 0 at the ship).
        float across = abs(vUv.x - 0.5) * 2.0;
        float shimmer = 0.55 + 0.45 * fbm3(vWorld.xz * vec2(0.35, 0.08) + vec2(0.0, -uTime * 0.4));
        a = exp(-pow(across / 0.55, 2.0)) * shimmer * smoothstep(0.0, 0.06, vUv.y) * pow(1.0 - vUv.y, 0.6);
    } else {
        vec2 c = vUv - 0.5;
        float r = length(c) * 2.0;
        a = smoothstep(1.0, 0.0, r) * (0.55 + 0.45 * smoothstep(0.9, 0.7, r));
    }
    vec3 col = applyFog(uColor, vDist);
    float fogA = 1.0 - clamp(1.0 - exp(-uFogDensity * uFogDensity * vDist * vDist), 0.0, 1.0);
    gl_FragColor = vec4(col, clamp(a * uOpacity * fogA, 0.0, 1.0));
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
}
`;

// Full-screen overlay: lightning flash, ending glow, storm vignette.
const OVERLAY_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const OVERLAY_FRAG = /* glsl */ `
uniform vec3 uFlashColor;
uniform float uFlash;
uniform vec3 uGlowColor;
uniform float uGlow;
uniform float uVignette;
varying vec2 vUv;
void main() {
    vec2 c = vUv - 0.5;
    float vig = smoothstep(0.35, 0.85, length(c * vec2(1.25, 1.0))) * uVignette;
    vec3 col = vec3(0.0);
    float a = vig;
    col = mix(col, uGlowColor, uGlow);
    a = max(a, uGlow);
    col = mix(col, uFlashColor, uFlash);
    a = max(a, uFlash);
    gl_FragColor = vec4(col, a);
}
`;

module.exports = { OCEAN_VERT, OCEAN_FRAG, SKY_VERT, SKY_FRAG, DECAL_VERT, DECAL_FRAG, OVERLAY_VERT, OVERLAY_FRAG };
