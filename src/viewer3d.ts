import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { MeshData, Vec3 } from './core/lines';

/** 3D preview: orthographic camera (same projection as the plot), Z up. */
export class Viewer3D {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.OrthographicCamera;
  private controls: OrbitControls;
  private model: THREE.Group | null = null;
  private radius = 50;
  private center = new THREE.Vector3();
  private anim: number | null = null;
  onViewChanged: (() => void) | null = null;

  constructor(private el: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setClearColor(0xf3f4f6);
    el.appendChild(this.renderer.domElement);
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(100, -100, 100);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.addEventListener('change', () => this.render());
    // Only a rotation by the user counts as a view change (not zoom / pan / setView)
    const before = new THREE.Vector3();
    this.controls.addEventListener('start', () => this.camera.getWorldDirection(before));
    this.controls.addEventListener('end', () => {
      const now = new THREE.Vector3();
      this.camera.getWorldDirection(now);
      if (now.dot(before) < 0.999999) this.onViewChanged?.();
    });
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6));
    const dl = new THREE.DirectionalLight(0xffffff, 1.6);
    dl.position.set(1, -2, 3);
    this.scene.add(dl);
    const dl2 = new THREE.DirectionalLight(0xffffff, 0.6);
    dl2.position.set(-2, 1, -1);
    this.scene.add(dl2);
    const axes = new THREE.AxesHelper(20);
    axes.name = 'axes';
    this.scene.add(axes);
    new ResizeObserver(() => this.resize()).observe(el);
    this.resize();
  }

  setMesh(mesh: MeshData) {
    if (this.model) {
      this.scene.remove(this.model);
      this.model.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
      });
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
    if (mesh.index) g.setIndex(new THREE.BufferAttribute(mesh.index, 1));
    const flat = g.index ? g.toNonIndexed() : g;
    flat.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({
      color: 0xb8c4d6, flatShading: true, side: THREE.DoubleSide,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, metalness: 0.05, roughness: 0.8,
    });
    const group = new THREE.Group();
    group.add(new THREE.Mesh(flat, mat));
    const edges = new THREE.EdgesGeometry(flat, 30);
    group.add(new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0x334155 })));
    this.model = group;
    this.scene.add(group);
    flat.computeBoundingSphere();
    flat.computeBoundingBox();
    const bb = flat.boundingBox!;
    bb.getCenter(this.center);
    this.radius = Math.max(1e-3, flat.boundingSphere!.radius);
    const axes = this.scene.getObjectByName('axes') as THREE.AxesHelper;
    axes.position.copy(bb.min);
    axes.scale.setScalar(this.radius * 0.4 / 20);
    this.controls.target.copy(this.center);
    this.camera.near = 0.01 * this.radius;
    this.camera.far = 100 * this.radius;
    this.camera.zoom = 1;
    this.resize();
  }

  /** Point the camera along dir (direction it looks), animated. */
  setView(dir: Vec3, up: Vec3, animate = true) {
    const d = new THREE.Vector3(...dir).normalize();
    // OrbitControls keeps camera.up = Z; avoid the pole by nudging along -up
    const u = new THREE.Vector3(...up).normalize();
    if (Math.abs(d.z) > 0.9999) d.addScaledVector(u, 1e-3).normalize();
    const dist = this.radius * 4;
    const endPos = this.center.clone().addScaledVector(d, -dist);
    if (!animate) {
      this.camera.position.copy(endPos);
      this.camera.lookAt(this.center);
      this.controls.update();
      this.render();
      return;
    }
    const start = this.camera.position.clone().sub(this.center);
    const end = endPos.clone().sub(this.center);
    const t0 = performance.now();
    if (this.anim) cancelAnimationFrame(this.anim);
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / 350);
      const e = t * (2 - t);
      const v = start.clone().normalize().lerp(end.clone().normalize(), e).normalize().multiplyScalar(dist);
      this.camera.position.copy(this.center).add(v);
      this.camera.lookAt(this.center);
      this.controls.update();
      this.render();
      if (t < 1) this.anim = requestAnimationFrame(step);
      else this.anim = null;
    };
    step();
  }

  /** Current camera direction and screen-up, for "follow 3D view". */
  getView(): { dir: Vec3; up: Vec3 } {
    const d = new THREE.Vector3();
    this.camera.getWorldDirection(d);
    const up = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
    return { dir: [d.x, d.y, d.z], up: [up.x, up.y, up.z] };
  }

  private resize() {
    const w = this.el.clientWidth || 1, h = this.el.clientHeight || 1;
    this.renderer.setSize(w, h);
    const a = w / h;
    const r = this.radius * 1.15;
    if (a >= 1) Object.assign(this.camera, { left: -r * a, right: r * a, top: r, bottom: -r });
    else Object.assign(this.camera, { left: -r, right: r, top: r / a, bottom: -r / a });
    this.camera.updateProjectionMatrix();
    this.render();
  }

  render() {
    this.renderer.render(this.scene, this.camera);
  }
}
