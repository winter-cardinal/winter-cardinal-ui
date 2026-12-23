/*
 * Copyright (C) 2019-2026 Toshiba Corporation
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EShape } from "../e-shape";
import { EShapeBoundary } from "../e-shape-boundary";
import { EShapeDefaults } from "../e-shape-defaults";
import { EShapeStrokeSide } from "../e-shape-stroke-side";
import { EShapeSectorTriangulated } from "./e-shape-sector-triangulated";
import { toSectorAngleCentric } from "./to-sector-angle-centric";
import { toSectorAngleEccentric } from "./to-sector-angle-eccentric";

/**
 * A sector triangulation.
 */
export class EShapeSectorTriangulatedImpl implements EShapeSectorTriangulated {
	/** The ratio of the outer edge, where the clipping is 1, to the edge of the anti-aliasing */
	protected static readonly SCALE = 1.1;

	/** The threshold to treat a value as zero in the divisions and the comparisons */
	protected static readonly EPSILON = 1e-9;

	// Work arrays shared by all the instances because they are used only in a single synchronous triangulation.
	// All of them are indexed by k, which is in [0, 2N].
	/** P: the points on the arc */
	protected static readonly WORK_ARC_X: number[] = [];
	protected static readonly WORK_ARC_Y: number[] = [];
	/** The lengths of the polyline P[0], ..., P[k] */
	protected static readonly WORK_ARC_L: number[] = [];
	/** The inward miter vectors of the arc */
	protected static readonly WORK_NORMAL_X: number[] = [];
	protected static readonly WORK_NORMAL_Y: number[] = [];
	/** The magnitudes of the tangents, that is, the speeds of the arc */
	protected static readonly WORK_SPEED: number[] = [];
	/** Q: the points on the normals */
	protected static readonly WORK_MEDIAL_X: number[] = [];
	protected static readonly WORK_MEDIAL_Y: number[] = [];
	/** The distances from P to Q */
	protected static readonly WORK_MEDIAL_D: number[] = [];
	/** R: the points on the arc shifted outward */
	protected static readonly WORK_RIM_X: number[] = [];
	protected static readonly WORK_RIM_Y: number[] = [];
	/** The vertices of the polygon at the bottom and the remaining vertices when clipping the ears */
	protected static readonly WORK_POLY_X: number[] = [];
	protected static readonly WORK_POLY_Y: number[] = [];
	protected static readonly WORK_POLY_L: number[] = [];

	protected _id: number;
	protected _parent: EShape;
	protected _width: number;
	protected _height: number;
	protected _strokeAlign: number;
	protected _strokeWidth: number;
	protected _strokeSideArc: boolean;
	protected _strokeSideBottom: boolean;
	protected _angle: number;
	protected _sizeX: number;
	protected _sizeY: number;
	protected _n: number;
	protected _uvOffsetY: number;
	protected _vertices: number[];
	protected _nvertices: number;
	protected _distances: number[];
	protected _lengths: number[];
	protected _clippings: number[];
	protected _uvs: number[];
	protected _indices: number[];
	protected _nindices: number;
	protected _boundary: EShapeBoundary;

	constructor(parent: EShape) {
		this._id = 0;
		this._parent = parent;
		this._width = 0;
		this._height = 0;
		this._strokeAlign = 0;
		this._strokeWidth = 0;
		this._strokeSideArc = true;
		this._strokeSideBottom = true;
		this._angle = 0;
		this._sizeX = 0;
		this._sizeY = 0;
		this._n = EShapeDefaults.CIRCLE_SEGMENT_COUNT >> 1;
		this._uvOffsetY = 0;
		this._vertices = [];
		this._nvertices = 0;
		this._distances = [];
		this._lengths = [];
		this._clippings = [];
		this._uvs = [];
		this._indices = [];
		this._nindices = 0;
		this._boundary = [0, 0, 0, 0];
	}

	get id(): number {
		this.triangulate();
		return this._id;
	}

	get vertices(): number[] {
		this.triangulate();
		return this._vertices;
	}

	get nvertices(): number {
		this.triangulate();
		return this._nvertices;
	}

	get distances(): number[] {
		this.triangulate();
		return this._distances;
	}

	get lengths(): number[] {
		this.triangulate();
		return this._lengths;
	}

	get clippings(): number[] {
		this.triangulate();
		return this._clippings;
	}

	get uvs(): number[] {
		this.triangulate();
		return this._uvs;
	}

	get indices(): number[] {
		this.triangulate();
		return this._indices;
	}

	get nindices(): number {
		this.triangulate();
		return this._nindices;
	}

	get boundary(): EShapeBoundary {
		this.triangulate();
		return this._boundary;
	}

	protected triangulate(): void {
		const isNotInitialized = this._id === 0;

		const parent = this._parent;
		const size = parent.size;
		const width = size.x;
		const height = size.y;
		const isRectChanged = this._width !== width || this._height !== height;

		const stroke = parent.stroke;
		const strokeAlign = stroke.align;
		const strokeSideArc = (stroke.side & EShapeStrokeSide.NOT_BOTTOM) !== 0;
		const strokeSideBottom = (stroke.side & EShapeStrokeSide.BOTTOM) !== 0;
		const strokeWidth = stroke.enable && (strokeSideArc || strokeSideBottom) ? stroke.width : 0;
		const isStrokeChanged =
			this._strokeAlign !== strokeAlign || this._strokeWidth !== strokeWidth;
		const isStrokeSideChanged =
			this._strokeSideArc !== strokeSideArc || this._strokeSideBottom !== strokeSideBottom;

		const angle = parent.angle;
		const isAngleChanged = this._angle !== angle;

		let isSizeChanged = false;
		let sizeX = this._sizeX;
		let sizeY = this._sizeY;
		if (isRectChanged || isStrokeChanged) {
			this._width = width;
			this._height = height;
			this._strokeAlign = strokeAlign;
			this._strokeWidth = strokeWidth;

			const s = strokeAlign * strokeWidth;
			sizeX = width * 0.5 + (0 <= width ? +s : -s);
			sizeY = height * 0.5 + (0 <= height ? +s : -s);
			isSizeChanged = this._sizeX !== sizeX || this._sizeY !== sizeY;
		}

		if (isNotInitialized || isSizeChanged || isStrokeSideChanged || isAngleChanged) {
			this._sizeX = sizeX;
			this._sizeY = sizeY;
			this._strokeSideArc = strokeSideArc;
			this._strokeSideBottom = strokeSideBottom;
			this._angle = angle;
			this.update(sizeX, sizeY, angle, strokeSideArc, strokeSideBottom);
		}
	}

	protected update(sx: number, sy: number, angle: number, ssa: boolean, ssb: boolean): void {
		// The number of the arc segments is 2n and the number of the points on the arc is m.
		const n = this._n;
		const m = 2 * n + 1;
		const nv = 4 * (m - 1) + 2 * (n + 7);
		const ni = 4 * n + 2 * (n + 5);
		this._nvertices = nv;
		this._nindices = ni;
		this._id += 1;

		// The eccentric angle ea of A and B, and the sine and cosine of it
		const ax = Math.abs(sx);
		const ay = Math.abs(sy);
		if (ax <= 0 || ay <= 0) {
			this.updateEmpty(ax, ay, nv, ni);
			return;
		}
		const ca = toSectorAngleCentric(angle);
		const ea = toSectorAngleEccentric(ax, ay, ca);
		const sea = Math.sin(ea);
		const cea = Math.cos(ea);
		const bx = ax * sea;
		const by = ay * cea;

		// The bounding box. It is wider than the end points if the arc is beyond the horizontal diameter,
		// and it is lower than the apex if the end points are below the apex.
		const ex = Math.PI * 0.5 <= ea ? ax : bx;
		if (ex <= 0) {
			this.updateEmpty(ax, ay, nv, ni);
			return;
		}
		const ey = 0 < by ? 0 : -by;
		const boundary = this._boundary;
		boundary[0] = -ex;
		boundary[1] = -ay;
		boundary[2] = +ex;
		boundary[3] = ey;

		// The sine and cosine of the geometric half central angle
		const oa = Math.sqrt(bx * bx + by * by);
		const st = bx / oa;
		const ct = by / oa;

		// The factors of the UVs and the signs of the flipping
		const fx = 1 / ex;
		const fy = 1 / (ay + ey);
		const gx = Math.sign(sx);
		const gy = Math.sign(sy);
		this._uvOffsetY = ay * fy;

		if (!ssa && ssb) {
			this.updateBottom(ax, ay, n, ea, sea, cea, bx, by, st, ct, fx, fy, gx, gy, nv, ni);
		} else if (ssa && !ssb) {
			if (ay <= ax) {
				this.updateArcX(ax, ay, n, ea, sea, cea, oa, st, ct, fx, fy, gx, gy, nv, ni);
			} else {
				this.updateArcY(ax, ay, n, ea, sea, cea, oa, st, ct, fx, fy, gx, gy, nv, ni);
			}
		} else {
			this.updateAll(ax, ay, n, ea, sea, cea, oa, st, ct, fx, fy, gx, gy, nv, ni);
		}
	}

	/**
	 * Fills the empty sector, which has no vertices to draw.
	 */
	protected updateEmpty(w: number, h: number, nv: number, ni: number): void {
		const boundary = this._boundary;
		boundary[0] = -w;
		boundary[1] = -h;
		boundary[2] = +w;
		boundary[3] = +h;
		this.pad(0, 0, nv, ni, 0);
	}

	/**
	 * Precondition:
	 * * 0 < w
	 * * 0 < h
	 * * No stroke at the arc
	 * * Stroke is enabled only on the bottom
	 * * nv: 2n + 12 = 2 (n + 2) for the two fans + 2 * 4 for the two quads
	 * * ni: 2n + 4
	 */
	protected updateBottom(
		w: number,
		h: number,
		n: number,
		ea: number,
		sea: number,
		cea: number,
		bx: number,
		by: number,
		st: number,
		ct: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number,
		nv: number,
		ni: number
	): void {
		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		// Reused for the distances from the straight sides
		const pd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const scale = EShapeSectorTriangulatedImpl.SCALE;

		// P[k] and the distance d[k] from the straight sides OA and OB for the left half, k in [0, N].
		// If the foot of the perpendicular to the line OA is beyond O, the distance is |OP|.
		// (st, ct) is the unit vector from A to O, so the inward unit normal of OA is (ct, -st).
		const da = ea / n;
		const cda = Math.cos(da);
		const sda = Math.sin(da);
		// The rotation of the eccentric angle by da, which is the rotation in the unit circle scaled by (w, h)
		const rxy = (w / h) * sda;
		const ryx = (h / w) * sda;
		let x = -bx;
		let y = -by;
		let dmax = 0;
		for (let k = 0; k < n; ++k) {
			const d = st * x + ct * y < 0 ? ct * x - st * y : Math.sqrt(x * x + y * y);
			px[k] = x;
			py[k] = y;
			pd[k] = d;
			px[m - 1 - k] = -x;
			py[m - 1 - k] = y;
			pd[m - 1 - k] = d;
			dmax = Math.max(dmax, d);

			// Rotate by da
			const nx = x * cda - y * rxy;
			y = y * cda + x * ryx;
			x = nx;
		}

		// Use the exact values at the center to prevent the accumulation of the errors.
		const dn = 0 < ct ? st * h : h;
		px[n] = 0;
		py[n] = -h;
		pd[n] = dn;
		dmax = Math.max(dmax, dn);
		if (dmax <= 0) {
			this.updateEmpty(w, h, nv, ni);
			return;
		}
		const fd = 1 / dmax;
		const fs = (scale - 1) * dmax;

		// The length of O is |OA| + the length of the arc. The length of the point p on the left or right half
		// is the one of O plus the projection of p to the straight side.
		let arcLength = 0;
		for (let k = 0; k < m - 1; ++k) {
			arcLength += Math.hypot(px[k + 1] - px[k], py[k + 1] - py[k]);
		}
		const l0 = Math.sqrt(bx * bx + by * by) + arcLength;

		// Triangle fans from O to the left half and the right half of the arc
		const indices = this._indices;
		let iv = 0;
		let ii = 0;

		// Left half
		const ivl = iv;
		this.writeVertex(iv++, 0, 0, l0, 1, fd, fx, fy, gx, gy);
		for (let k = 0; k <= n; ++k) {
			const vx = px[k];
			const vy = py[k];
			const length = l0 - st * vx - ct * vy;
			this.writeVertex(iv++, vx, vy, length, 1 - pd[k] * fd, fd, fx, fy, gx, gy);
		}
		for (let j = 1; j <= n; ++j) {
			indices[ii++] = ivl;
			indices[ii++] = ivl + j;
			indices[ii++] = ivl + j + 1;
		}

		// Right half
		const ivr = iv;
		this.writeVertex(iv++, 0, 0, l0, 1, fd, fx, fy, gx, gy);
		for (let k = n; k < m; ++k) {
			const vx = px[k];
			const vy = py[k];
			const length = l0 - st * vx + ct * vy;
			this.writeVertex(iv++, vx, vy, length, 1 - pd[k] * fd, fd, fx, fy, gx, gy);
		}
		for (let j = 1; j <= n; ++j) {
			indices[ii++] = ivr;
			indices[ii++] = ivr + j;
			indices[ii++] = ivr + j + 1;
		}

		// Quads O', A', A, O and O', B', B, O for the anti-aliasing of the straight sides.
		// O' is the intersection of the shifted straight sides, which must be above A and B.
		const yo = Math.min(fs / st, by < 0 ? -by : Infinity);
		const co = 1 + fd * st * yo;
		const ey = -by;

		// Left half: O', A', A, O
		const alx = -bx - fs * ct;
		const aly = ey + fs * st;
		const ivql = iv;
		this.writeVertex(iv++, 0, yo, l0 - ct * yo, co, fd, fx, fy, gx, gy);
		this.writeVertex(iv++, alx, aly, l0 - st * alx - ct * aly, scale, fd, fx, fy, gx, gy);
		this.writeVertex(iv++, -bx, ey, l0 + st * bx - ct * ey, 1, fd, fx, fy, gx, gy);
		this.writeVertex(iv++, 0, 0, l0, 1, fd, fx, fy, gx, gy);
		indices[ii++] = ivql;
		indices[ii++] = ivql + 1;
		indices[ii++] = ivql + 2;
		indices[ii++] = ivql;
		indices[ii++] = ivql + 2;
		indices[ii++] = ivql + 3;

		// Right half: O', B', B, O
		const arx = bx + fs * ct;
		const ary = ey + fs * st;
		const ivqr = iv;
		this.writeVertex(iv++, 0, yo, l0 + ct * yo, co, fd, fx, fy, gx, gy);
		this.writeVertex(iv++, arx, ary, l0 - st * arx + ct * ary, scale, fd, fx, fy, gx, gy);
		this.writeVertex(iv++, bx, ey, l0 - st * bx + ct * ey, 1, fd, fx, fy, gx, gy);
		this.writeVertex(iv++, 0, 0, l0, 1, fd, fx, fy, gx, gy);
		indices[ii++] = ivqr;
		indices[ii++] = ivqr + 1;
		indices[ii++] = ivqr + 2;
		indices[ii++] = ivqr;
		indices[ii++] = ivqr + 2;
		indices[ii++] = ivqr + 3;

		this.pad(iv, ii, nv, ni, fd);
	}

	/**
	 * Precondition:
	 * * 0 < w
	 * * 0 < h
	 * * h <= w
	 * * No stroke at the bottom
	 */
	protected updateArcX(
		w: number,
		h: number,
		n: number,
		ea: number,
		sea: number,
		cea: number,
		oa: number,
		st: number,
		ct: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number,
		nv: number,
		ni: number
	): void {
		this.computeArcMiters(w, h, n, ea, sea, cea);

		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;

		// Q[0] is A. Q[k] for k in (0, N) is on the axis y = 0 if A is on or below the axis,
		// otherwise on the straight side AO. Q[N] is O. The distance d[k] is the one from the edges of the polyline at P[k].
		const bx = w * sea;
		const by = h * cea;
		const isReflex = cea <= 0;
		qd[0] = 0;
		for (let k = 1; k < n; ++k) {
			const y = py[k];
			const nny = ny[k];
			let d = -1;
			if (!isReflex) {
				// dot(Nao, Np) where Nao = (-ct, st)
				const dn = st * nny - ct * nx[k];
				if (EShapeSectorTriangulatedImpl.EPSILON < Math.abs(dn)) {
					d = (ct * (px[k] + bx) - st * (y + by)) / dn;
				}
			}
			if (d < 0 && EShapeSectorTriangulatedImpl.EPSILON < Math.abs(nny)) {
				d = -y / nny;
			}
			qd[k] = d;
		}
		qd[n] = h / ny[n];
		this.fillDistances(qd, n);

		// If A is on or below the axis, Q[0] = A is on AO and Q[1] is on the axis, so the quad 0 is the pentagon
		this.writeArc(w, h, n, h, isReflex ? 0 : -1, fx, fy, gx, gy, nv, ni);
	}

	/**
	 * Precondition:
	 * * 0 < w
	 * * 0 < h
	 * * w < h
	 * * No stroke at the bottom
	 */
	protected updateArcY(
		w: number,
		h: number,
		n: number,
		ea: number,
		sea: number,
		cea: number,
		oa: number,
		st: number,
		ct: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number,
		nv: number,
		ni: number
	): void {
		this.computeArcMiters(w, h, n, ea, sea, cea);

		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;

		// Q[0] is A. Q[k] for k in (0, N) is on the straight side AO if P[k] is below the horizontal diameter,
		// otherwise on the axis x = 0. Q[N] is on the axis with the same distance as Q[N - 1].
		// ko is the last index on the straight side AO, so the quad ko is the pentagon.
		const bx = w * sea;
		const by = h * cea;
		const below = EShapeSectorTriangulatedImpl.EPSILON * h;
		let ko = 0;
		qd[0] = 0;
		for (let k = 1; k < n; ++k) {
			let d = -1;
			if (below < py[k]) {
				ko = k;
				// dot(Nao, Np) where Nao = (-ct, st)
				const dn = st * ny[k] - ct * nx[k];
				if (EShapeSectorTriangulatedImpl.EPSILON < Math.abs(dn)) {
					d = (ct * (px[k] + bx) - st * (py[k] + by)) / dn;
				}
			}
			if (d < 0 && EShapeSectorTriangulatedImpl.EPSILON < Math.abs(nx[k])) {
				d = -px[k] / nx[k];
			}
			qd[k] = d;
		}
		this.fillDistances(qd, n - 1);
		qd[n] = qd[n - 1];

		// The nearest point of the arc from O is the end point or the one on the horizontal diameter
		this.writeArc(w, h, n, Math.PI * 0.5 <= ea ? w : oa, ko, fx, fy, gx, gy, nv, ni);
	}

	/**
	 * Computes P[k], the points on the left half of the arc, the lengths of the polyline P[0], ..., P[k],
	 * and Np[k], the inward miter vectors, in the work arrays for k in [0, N].
	 *
	 * The component of Np perpendicular to the edges P[k - 1]P[k] and P[k]P[k + 1] is 1,
	 * so Q = P + d Np is at the distance d from both edges.
	 * Np[0] is the unit normal of the edge P[0]P[1], and the edge after P[N] is the mirror of the one before.
	 */
	protected computeArcMiters(
		w: number,
		h: number,
		n: number,
		ea: number,
		sea: number,
		cea: number
	): void {
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;

		// The rotation of the eccentric angle by da, which is the rotation in the unit circle scaled by (w, h)
		const da = ea / n;
		const cda = Math.cos(da);
		const sda = Math.sin(da);
		const rxy = (w / h) * sda;
		const ryx = (h / w) * sda;
		let x = -w * sea;
		let y = -h * cea;
		for (let k = 0; k < n; ++k) {
			px[k] = x;
			py[k] = y;

			// Rotate by da
			const nxt = x * cda - y * rxy;
			y = y * cda + x * ryx;
			x = nxt;
		}

		// Use the exact values at the center to prevent the accumulation of the errors.
		px[n] = 0;
		py[n] = -h;

		// The edge from P[0] to P[1]. Np[0] is its normal because P[0] has no previous edge.
		let ex = px[1] - px[0];
		let ey = py[1] - py[0];
		let el = Math.sqrt(ex * ex + ey * ey);
		let hx = ex / el;
		let hy = ey / el;
		ls[0] = 0;
		ls[1] = el;
		nx[0] = -hy;
		ny[0] = hx;
		for (let k = 1; k <= n; ++k) {
			// The next edge. The one after P[N] is the mirror of the one before.
			let nhx = hx;
			let nhy = -hy;
			if (k < n) {
				ex = px[k + 1] - px[k];
				ey = py[k + 1] - py[k];
				el = Math.sqrt(ex * ex + ey * ey);
				nhx = ex / el;
				nhy = ey / el;
				ls[k + 1] = ls[k] + el;
			}

			// Vp = (-Hp.y, Hp.x). Tp is the tangent of the half of the angle between the normals.
			const vx = -hy;
			const vy = hx;
			const dv = -nhy * vx + nhx * vy;
			const dh = -nhy * hx + nhx * hy;
			const t = 0 < dv ? dh / (1 + dv) : (1 - dv) / dh;
			nx[k] = vx + t * hx;
			ny[k] = vy + t * hy;

			hx = nhx;
			hy = nhy;
		}
		nx[n] = 0;
	}

	/**
	 * Replaces the invalid (negative) distances in [0, last] with the nearest valid ones.
	 */
	protected fillDistances(qd: number[], last: number): void {
		for (let k = 1; k <= last; ++k) {
			if (qd[k] < 0) {
				qd[k] = qd[k - 1];
			}
		}
		for (let k = last - 1; 0 <= k; --k) {
			if (qd[k] < 0) {
				qd[k] = qd[k + 1];
			}
		}
	}

	/**
	 * Returns the length at (x, y) in the frame of the edge P[k]P[k + 1],
	 * which is the length at P[k] plus the projection to the edge.
	 */
	protected toArcLength(k: number, x: number, y: number): number {
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const ex = px[k + 1] - px[k];
		const ey = py[k + 1] - py[k];
		const el = Math.sqrt(ex * ex + ey * ey);
		if (el <= 0) {
			return ls[k];
		}
		return ls[k] + ((x - px[k]) * ex + (y - py[k]) * ey) / el;
	}

	/**
	 * Returns the twice of the signed area of the triangle (ax, ay), (bx, by), (cx, cy).
	 */
	protected toArea(
		ax: number,
		ay: number,
		bx: number,
		by: number,
		cx: number,
		cy: number
	): number {
		return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
	}

	/**
	 * Writes the sector whose stroke is only at the arc from P, Np and d[k] for k in [0, N] in the work arrays.
	 * The sector is the strips and the pentagons at the bottom.
	 *
	 * @param dO - The distance from O to the arc
	 * @param ko - The index k of the quad which is the pentagon P[k], P[k + 1], Q[k + 1], O, Q[k]
	 * because Q[k] is on the straight side AO and Q[k + 1] is not, or -1 if there is no such quad.
	 */
	protected writeArc(
		w: number,
		h: number,
		n: number,
		dO: number,
		ko: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number,
		nv: number,
		ni: number
	): void {
		const m = 2 * n + 1;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;

		// The distance field must cover O if O is the vertex of the polygons
		let dmax = 0;
		for (let k = 0; k <= n; ++k) {
			dmax = Math.max(dmax, qd[k]);
		}
		if (0 <= ko) {
			dmax = Math.max(dmax, dO);
		}
		if (!(0 < dmax)) {
			this.updateEmpty(w, h, nv, ni);
			return;
		}
		const fd = 1 / dmax;

		this.writeStrips(n, fd, dmax, fx, fy, gx, gy);
		let iv = 4 * (m - 1);
		let ii = 6 * (m - 1);

		// The rest of the sector. No stroke and no anti-aliasing at the straight sides.
		const co = 1 - dO * fd;
		if (0 <= ko) {
			// Pentagon: Q[k], Q[k + 1], O for the left quad k = ko and the mirrored quad
			const indices = this._indices;
			const kr = m - 2 - ko;
			const ivl = 4 * ko;
			const ivr = 4 * kr;
			const ivol = iv++;
			const ivor = iv++;
			this.writeVertex(ivol, 0, 0, this.toArcLength(ko, 0, 0), co, fd, fx, fy, gx, gy);
			this.writeVertex(ivor, 0, 0, this.toArcLength(kr, 0, 0), co, fd, fx, fy, gx, gy);
			indices[ii++] = ivl + 1;
			indices[ii++] = ivl + 3;
			indices[ii++] = ivol;
			indices[ii++] = ivr + 1;
			indices[ii++] = ivr + 3;
			indices[ii++] = ivor;
		}

		this.pad(iv, ii, nv, ni, fd);
	}

	/**
	 * Writes the strip P[k], P[k + 1], Q[k + 1], Q[k] for k in [0, 2N) from P, Np, d[k] and the lengths
	 * for k in [0, N] in the work arrays. The right half is mirrored from the left half in the work arrays.
	 * It writes 4 * 2N vertices and 6 * 2N indices from the head.
	 *
	 * The strip is triangulated by the diagonal P[k]Q[k + 1] in the left half
	 * and by Q[k]P[k + 1] in the right half unless the quad is concave there. P is replaced with R,
	 * the point shifted outward for the anti-aliasing.
	 * Each quad owns its vertices so that the lengths are exact at the outline.
	 *
	 * @param dmax - The distance where the clipping decreases from 1 to 0
	 */
	protected writeStrips(
		n: number,
		fd: number,
		dmax: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): void {
		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const rx = EShapeSectorTriangulatedImpl.WORK_RIM_X;
		const ry = EShapeSectorTriangulatedImpl.WORK_RIM_Y;
		const scale = EShapeSectorTriangulatedImpl.SCALE;
		const fs = (scale - 1) * dmax;

		// Q[k] and R[k] for the left half
		for (let k = 0; k <= n; ++k) {
			qx[k] = px[k] + qd[k] * nx[k];
			qy[k] = py[k] + qd[k] * ny[k];
			rx[k] = px[k] - fs * nx[k];
			ry[k] = py[k] - fs * ny[k];
		}
		qx[n] = 0;

		// The right half is the mirror of the left half
		for (let k = 0; k < n; ++k) {
			const j = m - 1 - k;
			px[j] = -px[k];
			py[j] = py[k];
			qx[j] = -qx[k];
			qy[j] = qy[k];
			qd[j] = qd[k];
			rx[j] = -rx[k];
			ry[j] = ry[k];
			ls[j] = 2 * ls[n] - ls[k];
		}

		const indices = this._indices;
		let iv = 0;
		let ii = 0;
		for (let k = 0; k < m - 1; ++k) {
			const r0x = rx[k];
			const r0y = ry[k];
			const q0x = qx[k];
			const q0y = qy[k];
			const r1x = rx[k + 1];
			const r1y = ry[k + 1];
			const q1x = qx[k + 1];
			const q1y = qy[k + 1];
			this.writeVertex(
				iv,
				r0x,
				r0y,
				this.toArcLength(k, r0x, r0y),
				scale,
				fd,
				fx,
				fy,
				gx,
				gy
			);
			this.writeVertex(
				iv + 1,
				q0x,
				q0y,
				this.toArcLength(k, q0x, q0y),
				1 - qd[k] * fd,
				fd,
				fx,
				fy,
				gx,
				gy
			);
			this.writeVertex(
				iv + 2,
				r1x,
				r1y,
				this.toArcLength(k, r1x, r1y),
				scale,
				fd,
				fx,
				fy,
				gx,
				gy
			);
			this.writeVertex(
				iv + 3,
				q1x,
				q1y,
				this.toArcLength(k, q1x, q1y),
				1 - qd[k + 1] * fd,
				fd,
				fx,
				fy,
				gx,
				gy
			);
			// The diagonal must start from the reflex vertex if any.
			// The default is P[k]Q[k + 1] for the left half and Q[k]P[k + 1] for the right half.
			const isDiagonalA =
				k < n
					? 0 <= this.toArea(r0x, r0y, r1x, r1y, q1x, q1y) &&
					  0 <= this.toArea(r0x, r0y, q1x, q1y, q0x, q0y)
					: this.toArea(r0x, r0y, r1x, r1y, q0x, q0y) < 0 ||
					  this.toArea(r1x, r1y, q1x, q1y, q0x, q0y) < 0;
			if (isDiagonalA) {
				indices[ii++] = iv;
				indices[ii++] = iv + 2;
				indices[ii++] = iv + 3;
				indices[ii++] = iv;
				indices[ii++] = iv + 3;
				indices[ii++] = iv + 1;
			} else {
				indices[ii++] = iv;
				indices[ii++] = iv + 2;
				indices[ii++] = iv + 1;
				indices[ii++] = iv + 2;
				indices[ii++] = iv + 3;
				indices[ii++] = iv + 1;
			}
			iv += 4;
		}
	}

	/**
	 * Precondition:
	 * * 0 < w
	 * * 0 < h
	 * * Stroke on the arc and the bottom
	 * * nv: 8n for the strips + 2 * (n + 7) for the polygons at the bottom and the extra vertices
	 * * ni: 4n for the strips + 2 * (n + 5) for the polygons at the bottom and the extra triangles
	 *
	 * Q[k] = P[k] + d[k] Np[k] is the point on the normal Np[k] which is at the same distance d[k]
	 * from the arc and the straight side AO. The distance to AO is the one to O if the foot of the perpendicular is beyond O.
	 * Q[k] is clamped on the axis x = 0 for k in [ic, N], where ic is the first k at which Q[k] reaches the axis.
	 * C is on the axis at the same distance from the line P[ic - 1]P[ic] and from the straight sides (the line AO if the sector is convex,
	 * the point O otherwise). It is the intersection of the axis and the line Q[ic - 1]Q[ic] before the clamp
	 * unless Q[ic] comes from the point O in a convex sector, where the line is not the medial axis.
	 * The distance at C is the one from the line P[ic - 1]P[ic].
	 * ic is N + 1 if Q[k] does not reach the axis for k in [0, N).
	 *
	 * If the sector is wider than the semi-ellipse and h < w, the normals at the lower arc cross the axis y = 0
	 * before they reach the medial axis of the straight sides, and so do the ones at the upper arc whose mirror images are on the arc.
	 * Q[k] is clamped on the axis y = 0 for such k in [js, je], and the polygon at the bottom goes
	 * through JL and JU, the points where the medial axis crosses the axis y = 0, instead of Q[js], ..., Q[je].
	 */
	protected updateAll(
		w: number,
		h: number,
		n: number,
		ea: number,
		sea: number,
		cea: number,
		oa: number,
		st: number,
		ct: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number,
		nv: number,
		ni: number
	): void {
		this.computeArcMiters(w, h, n, ea, sea, cea);

		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const epsilon = EShapeSectorTriangulatedImpl.EPSILON;
		const scale = EShapeSectorTriangulatedImpl.SCALE;

		// A = (-bx, -by). Nao = (ct, -st) is the inward unit normal of AO
		// and Mao = (st, ct) is the unit vector from A to O, whose distance |OA| is oa.
		const bx = w * sea;
		const by = h * cea;
		const isWideReflex = h < w && cea < 0;
		qd[0] = 0;
		qx[0] = -bx;
		qy[0] = -by;
		for (let k = 1; k < n; ++k) {
			const x = px[k];
			const y = py[k];
			const vx = x + bx;
			const vy = y + by;
			const den = 1 - (ct * nx[k] - st * ny[k]);
			let d = -1;
			let isBeyond = true;
			if (epsilon < den) {
				d = (ct * vx - st * vy) / den;
				const t = st * (vx + d * nx[k]) + ct * (vy + d * ny[k]);
				if (isWideReflex && t < 0) {
					// The foot of the perpendicular is beyond A, so AO is not the nearest side
					d = Infinity;
					isBeyond = false;
				} else {
					isBeyond = oa < t;
				}
			}
			if (isBeyond) {
				// d = |Q - O| where Q = P + d Np, that is, C0 d^2 + 2 C1 d + C2 = 0.
				// The roots are written as C2 / (-C1 -+ sqrt(C1^2 - C0 C2)) to avoid the cancellation when C0 is almost zero.
				// The smaller non-negative root is used. If there is none, d = -0.5 C2 / C1.
				const c0 = nx[k] * nx[k] + ny[k] * ny[k] - 1;
				const c1 = x * nx[k] + y * ny[k];
				const c2 = x * x + y * y;
				d = -1;
				const disc = c1 * c1 - c0 * c2;
				if (0 <= disc) {
					const s = Math.sqrt(disc);
					const d0 = -c1 - s;
					const d1 = -c1 + s;
					if (epsilon < Math.abs(d0)) {
						const r = c2 / d0;
						if (0 <= r) {
							d = r;
						}
					}
					if (epsilon < Math.abs(d1)) {
						const r = c2 / d1;
						if (0 <= r && (d < 0 || r < d)) {
							d = r;
						}
					}
				}
				if (d < 0) {
					if (c1 < -epsilon) {
						d = (-0.5 * c2) / c1;
					} else {
						d = qd[k - 1];
					}
				}
			}
			qd[k] = d;
			qx[k] = x + d * nx[k];
			qy[k] = y + d * ny[k];
		}

		// If the sector is wider than the semi-ellipse and h < w, Q[k] on the lower arc crosses the axis y = 0
		// and gets nearer to the mirrored upper arc than to the straight side, and vice versa.
		// Q[k] is clamped on the axis for k in [js, je] where Q crosses the axis and the mirrored arc exists.
		const da = ea / n;
		let js = n;
		let je = -1;
		// The points on the normals at P[js] and P[je] before the clamp, which are on the medial axis of the straight sides and the arc
		let isx = 0;
		let isy = 0;
		let isd = Infinity;
		let iex = 0;
		let iey = 0;
		let ied = Infinity;
		if (isWideReflex) {
			const kmax = 2 * ea - Math.PI + epsilon;
			for (let k = 1; k < n; ++k) {
				if (k * da <= kmax && epsilon < Math.abs(ny[k]) && -py[k] / ny[k] < qd[k]) {
					js = Math.min(js, k);
					je = k;
				}
			}
			if (js <= je) {
				isx = qx[js];
				isy = qy[js];
				isd = qd[js];
				iex = qx[je];
				iey = qy[je];
				ied = qd[je];
			}
			for (let k = js; k <= je; ++k) {
				qd[k] = epsilon < Math.abs(ny[k]) ? -py[k] / ny[k] : qd[k - 1];
				qx[k] = px[k] + qd[k] * nx[k];
				qy[k] = 0;
			}
		}
		for (let k = 1; k < n; ++k) {
			if (!(qd[k] < Infinity)) {
				qd[k] = qd[k - 1];
				qx[k] = px[k] + qd[k] * nx[k];
				qy[k] = py[k] + qd[k] * ny[k];
			}
		}

		// ic is the first k where Q[k] reaches the axis x = 0
		let ic = n + 1;
		for (let k = 1; k < n; ++k) {
			if ((k < js || je < k) && 0 <= qx[k]) {
				ic = k;
				break;
			}
		}
		if (ic <= js) {
			js = n;
			je = -1;
		}

		let cy = 0;
		let cd = 0;
		if (ic < n) {
			const t = qx[ic - 1] / (qx[ic - 1] - qx[ic]);
			cy = qy[ic - 1] + t * (qy[ic] - qy[ic - 1]);
			// The distance at C is the one from the line P[ic - 1]P[ic] so that the polygon P[ic - 1], P[ic], Q[ic], C, Q[ic - 1]
			// has the distance field of the edge, that is, dot(Vp, C - P[ic - 1]) where Vp is the inward unit normal of the edge.
			// The edge length is already in ls.
			const ex = px[ic] - px[ic - 1];
			const ey = py[ic] - py[ic - 1];
			const el = ls[ic] - ls[ic - 1];
			cd = 0 < el ? (ey * px[ic - 1] + ex * (cy - py[ic - 1])) / el : qd[ic - 1];
			// C is on the axis x = 0 at the same distance from the line P[ic - 1]P[ic] and from the straight sides,
			// that is, the line AO if the sector is convex or the point O if the sector is reflex.
			// Q[ic] may come from the point O even if the sector is convex, in which case the line Q[ic - 1]Q[ic] is not the medial axis.
			if (0 < el) {
				const vx = -ey / el;
				const vy = ex / el;
				const den = vy + (0 < ct ? st : 1);
				if (epsilon < Math.abs(den)) {
					const y = (vx * px[ic - 1] + vy * py[ic - 1]) / den;
					if (-h < y && y < 0) {
						cy = y;
						cd = -vx * px[ic - 1] + vy * (y - py[ic - 1]);
					}
				}
			}
			for (let k = ic; k < n; ++k) {
				qd[k] = epsilon < Math.abs(nx[k]) ? -px[k] / nx[k] : qd[k - 1];
			}
			qd[n] = qd[n - 1];
		} else {
			// Q[N] = O + d[N] No where No is the unit normal at O
			qd[n] = h / (ny[n] - (0 <= ct ? -1 / st : -1));
		}

		let dmax = cd;
		for (let k = 0; k <= n; ++k) {
			dmax = Math.max(dmax, qd[k]);
		}
		if (!(0 < dmax && dmax < Infinity)) {
			this.updateEmpty(w, h, nv, ni);
			return;
		}
		const fd = 1 / dmax;
		const fs = (scale - 1) * dmax;

		this.writeStrips(n, fd, dmax, fx, fy, gx, gy);
		let iv = 4 * (m - 1);
		let ii = 6 * (m - 1);

		// The triangle Q[ic - 1], Q[ic], C and the mirrored one fill the gap between the strips and the polygons at the bottom.
		const indices = this._indices;
		const hasC = ic < n;
		const kq = hasC ? ic : n + 1;
		if (hasC) {
			const kl = ic - 1;
			const kr = m - 1 - ic;
			const co = 1 - cd * fd;
			this.writeVertex(iv, 0, cy, this.toArcLength(kl, 0, cy), co, fd, fx, fy, gx, gy);
			indices[ii++] = 4 * kl + 1;
			indices[ii++] = 4 * kl + 3;
			indices[ii++] = iv++;
			this.writeVertex(iv, 0, cy, this.toArcLength(kr, 0, cy), co, fd, fx, fy, gx, gy);
			indices[ii++] = 4 * kr + 1;
			indices[ii++] = 4 * kr + 3;
			indices[ii++] = iv++;
		}

		// The bottom polygon crosses the axis y = 0 at JL between Q[js - 1] and the point on the normal at P[js] before the clamp,
		// and at JU between the point at P[je] before the clamp and Q[je + 1] (or C).
		let jlx = 0;
		let jld = 0;
		let jux = 0;
		let jud = 0;
		if (js <= je) {
			const hasIs = isd < Infinity;
			const sx = hasIs ? isx : qx[js];
			const sy = hasIs ? isy : qy[js];
			const sd = hasIs ? isd : qd[js];
			const ya = qy[js - 1];
			const tl = epsilon < ya - sy ? Math.max(0, Math.min(1, ya / (ya - sy))) : 0.5;
			jlx = qx[js - 1] + tl * (sx - qx[js - 1]);
			jld = qd[js - 1] + tl * (sd - qd[js - 1]);

			const hasIe = ied < Infinity;
			const xb = je + 1 < kq ? qx[je + 1] : 0;
			const yb = je + 1 < kq ? qy[je + 1] : cy;
			const db = je + 1 < kq ? qd[je + 1] : cd;
			if (hasIe) {
				const tu = epsilon < iey - yb ? Math.max(0, Math.min(1, iey / (iey - yb))) : 0.5;
				jux = iex + tu * (xb - iex);
				jud = ied + tu * (db - ied);
			} else {
				// The straight side is not the nearest at P[je], so the clamped Q[je] is far from the junction.
				// The junction is on the medial axis of the straight side and the arc, which is Q[je + 1], Q[je + 2], ...,
				// so it is the point where the extension of the edge Q[je + 1]Q[je + 2] backward reaches the axis.
				const xc = je + 2 < kq ? qx[je + 2] : 0;
				const yc = je + 2 < kq ? qy[je + 2] : cy;
				const dc = je + 2 < kq ? qd[je + 2] : cd;
				const tu = yb < 0 && epsilon < yb - yc ? yb / (yb - yc) : 0;
				jux = Math.max(qx[je], xb + tu * (xc - xb));
				jud = db + tu * (dc - db);
			}
			// The junctions are on the axis y = 0 where the distance to the straight side AO is equal to the one to the arc.
			// The latter is the one at the clamped Q, which is on the axis too.
			jlx = this.toJunctionX(qx[js], qd[js], jlx, bx, by);
			jld = qd[js];
			jux = this.toJunctionX(qx[je], qd[je], jux, bx, by);
			jud = qd[je];
		}

		// The polygons O', A', Q[0], ..., Q[js - 1], JL, JU, Q[je + 1], ..., Q[ic - 1], C, O at the bottom.
		// O' is the intersection of the shifted straight sides, which must be above A and B.
		const yo = Math.min(fs / st, by < 0 ? -by : Infinity);
		const l0 = oa + 2 * ls[n];
		for (let f = 1; -1 <= f; f -= 2) {
			const count = this.writeSide(
				iv,
				ii,
				f,
				kq,
				hasC,
				cy,
				cd,
				js,
				je,
				jlx,
				jld,
				jux,
				jud,
				yo,
				l0,
				bx,
				by,
				st,
				ct,
				fd,
				fs,
				fx,
				fy,
				gx,
				gy
			);
			iv += count;
			ii += 3 * (count - 2);

			// The triangles Q[js - 1], Q[js], JL and JU, Q[je], Q[je + 1] fill the gap between the strips and the polygon.
			// The mirrored ones have the quads of the mirrored indices, whose vertices are in the reversed order.
			// JL and JU are written again for the triangles because the lengths of the strips are the ones of the arc,
			// whereas the lengths of the polygon are the ones of the straight side.
			if (js <= je) {
				const ql = 0 < f ? js - 1 : m - 1 - js;
				const qu = 0 < f ? je : m - 2 - je;
				const xl = f * jlx;
				const xu = f * jux;
				this.writeVertex(
					iv,
					xl,
					0,
					this.toArcLength(ql, xl, 0),
					1 - jld * fd,
					fd,
					fx,
					fy,
					gx,
					gy
				);
				this.writeVertex(
					iv + 1,
					xu,
					0,
					this.toArcLength(qu, xu, 0),
					1 - jud * fd,
					fd,
					fx,
					fy,
					gx,
					gy
				);
				indices[ii++] = 4 * ql + 1;
				indices[ii++] = 4 * ql + 3;
				indices[ii++] = iv;
				indices[ii++] = iv + 1;
				indices[ii++] = 4 * qu + 1;
				indices[ii++] = 4 * qu + 3;
				iv += 2;
			}
		}

		this.pad(iv, ii, nv, ni, fd);
	}

	/**
	 * Returns x in [xe, 0] where the distance from (x, 0) to the straight side AO, A = (-bx, -by), is e.
	 * The distance is decreasing toward the apex O, so it is found by the bisection.
	 * If the distance at xe is not greater than e, the fallback is returned.
	 */
	protected toJunctionX(xe: number, e: number, fallback: number, bx: number, by: number): number {
		if (!(this.toSideDistance(xe, bx, by) > e)) {
			return fallback;
		}
		let lo = xe;
		let hi = 0;
		for (let i = 0; i < 32; ++i) {
			const mid = 0.5 * (lo + hi);
			if (this.toSideDistance(mid, bx, by) > e) {
				lo = mid;
			} else {
				hi = mid;
			}
		}
		return 0.5 * (lo + hi);
	}

	/**
	 * Returns the distance from (x, 0) to the segment AO where A = (-bx, -by) and O is the origin.
	 */
	protected toSideDistance(x: number, bx: number, by: number): number {
		const l2 = bx * bx + by * by;
		const t = Math.max(0, Math.min(1, (-x * bx) / l2));
		return Math.hypot(x + t * bx, t * by);
	}

	/**
	 * Writes the polygon O, O', A', Q[0], ..., Q[kq - 1], C at the bottom as the triangle fan from O
	 * and returns the number of the written vertices.
	 * The straight side OA is the outline of the polygon, so the lengths are the ones of the straight side.
	 * Q[k] for k in [js, je] are replaced with the single point J = (jx, 0) if js <= je.
	 *
	 * @param f - 1 for the left half or -1 for the right half, which is the mirror of the left half
	 * @param hasC - True if the polygon has C
	 */
	protected writeSide(
		iv: number,
		ii: number,
		f: number,
		kq: number,
		hasC: boolean,
		cy: number,
		cd: number,
		js: number,
		je: number,
		jlx: number,
		jld: number,
		jux: number,
		jud: number,
		yo: number,
		l0: number,
		bx: number,
		by: number,
		st: number,
		ct: number,
		fd: number,
		fs: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): number {
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const scale = EShapeSectorTriangulatedImpl.SCALE;
		const indices = this._indices;

		// The length of the point (x, y) of the left half is the one of O plus the projection to the straight side
		const ivo = iv;
		this.writeVertex(iv++, 0, 0, l0, 1, fd, fx, fy, gx, gy);
		const ivc = iv;
		this.writeVertex(iv++, 0, yo, l0 - f * ct * yo, 1 + fd * st * yo, fd, fx, fy, gx, gy);
		const ax = -bx - fs * ct;
		const ay = -by + fs * st;
		this.writeVertex(iv++, f * ax, ay, l0 - f * (st * ax + ct * ay), scale, fd, fx, fy, gx, gy);
		for (let k = 0; k < kq; ++k) {
			if (js <= k && k <= je) {
				if (k === js) {
					// JL and JU are on the axis y = 0
					const lengthl = l0 - f * (st * jlx);
					this.writeVertex(iv++, f * jlx, 0, lengthl, 1 - jld * fd, fd, fx, fy, gx, gy);
					const lengthu = l0 - f * (st * jux);
					this.writeVertex(iv++, f * jux, 0, lengthu, 1 - jud * fd, fd, fx, fy, gx, gy);
				}
				continue;
			}
			const x = qx[k];
			const y = qy[k];
			const length = l0 - f * (st * x + ct * y);
			this.writeVertex(iv++, f * x, y, length, 1 - qd[k] * fd, fd, fx, fy, gx, gy);
		}
		if (hasC) {
			this.writeVertex(iv++, 0, cy, l0 - f * ct * cy, 1 - cd * fd, fd, fx, fy, gx, gy);
		}

		// The mirror reverses the winding
		for (let i = ivc + 1; i < iv; ++i) {
			indices[ii++] = ivo;
			indices[ii++] = 0 < f ? i - 1 : i;
			indices[ii++] = 0 < f ? i : i - 1;
		}
		return iv - ivo;
	}

	/**
	 * Writes a vertex.
	 *
	 * @param x - The X coordinate in the frame where the sizes are positive
	 * @param y - The Y coordinate in the frame where the sizes are positive
	 * @param fd - The inverse of the distance where the clipping decreases from 1 to 0
	 * @param fx - The factor to convert x to the UV
	 * @param fy - The factor to convert y to the UV, where the UV is zero at the top of the bounding box
	 * @param gx - The sign of the X size, which flips the vertex
	 * @param gy - The sign of the Y size, which flips the vertex
	 */
	protected writeVertex(
		iv: number,
		x: number,
		y: number,
		length: number,
		clipping: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): void {
		const iv2 = iv << 1;
		this._vertices[iv2] = gx * x;
		this._vertices[iv2 + 1] = gy * y;
		this._distances[iv] = fd;
		this._lengths[iv] = length;
		this._clippings[iv] = clipping;
		this._uvs[iv2] = 0.5 * (x * fx + 1);
		this._uvs[iv2 + 1] = this._uvOffsetY + y * fy;
	}

	/**
	 * Fills the unused tail with degenerated triangles and trims the arrays
	 * so that the buffers always hold exactly `nv` vertices and `ni` triangles.
	 */
	protected pad(iv: number, ii: number, nv: number, ni: number, distance: number): void {
		for (let i = iv; i < nv; ++i) {
			const vertex2 = i << 1;
			this._vertices[vertex2] = 0;
			this._vertices[vertex2 + 1] = 0;
			this._distances[i] = distance;
			this._lengths[i] = 0;
			this._clippings[i] = 0;
			this._uvs[vertex2] = 0.5;
			this._uvs[vertex2 + 1] = 0.5;
		}
		for (let i = ii; i < ni * 3; ++i) {
			this._indices[i] = 0;
		}
		this._vertices.length = nv * 2;
		this._distances.length = nv;
		this._lengths.length = nv;
		this._clippings.length = nv;
		this._uvs.length = nv * 2;
		this._indices.length = ni * 3;
	}
}
