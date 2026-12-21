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
 * Triangulates a sector whose arc is on the ellipse with the semi-axes (w, h) centered at the origin O.
 * The vertices are computed in the frame where w and h are positive and flipped at the end.
 *
 * ## Points
 *
 * - O: the apex of the sector, the origin
 * - A, B: the end points of the arc, (-w sin(ea), -h cos(ea)) and (+w sin(ea), -h cos(ea)),
 *   where the eccentric angle ea is in (0, PI]. A and B are below O if ea is greater than PI / 2
 *   and the sector is a reflex polygon at O.
 * - C: the point where the area of the sector becomes zero when the sector shrinks, (0, -h / (1 + sin(ca)))
 * - P[k]: the points on the arc, k in [0, 2N] (P[0] = A, P[N] is the top, P[2N] = B)
 * - Q[k]: the points on the medial axis of the sector, which are on the normal of the arc at P[k]
 *   and equidistant from the arc and the straight sides (Q[0] = A, Q[N] = C, Q[2N] = B).
 *   The distance to a straight side is the one to O if the foot of the perpendicular is beyond O.
 * - R[k]: the points P[k] shifted outward for the anti-aliasing
 * - O': the point O shifted outward for the anti-aliasing
 *
 * If the half central angle is almost PI, the sector is the whole ellipse. It has no straight sides.
 *
 * ## Stroke sides
 *
 * The arc is stroked if any of the LEFT, TOP and RIGHT bits of the stroke side is set (ARC below),
 * and the straight sides are stroked if the BOTTOM bit is set.
 * The clipping of a vertex is 1 on the outline and decreases toward the inside by (the distance from the outline) * fd,
 * where the outline is the arc and/or the straight sides depending on the stroke side.
 *
 * - ARC and BOTTOM (and NONE): the stroke is at the arc and the straight sides.
 *   The sector is triangulated into the strip P[k], P[k + 1], Q[k + 1], Q[k] and
 *   the two polygons O', A', Q[0], ..., Q[N] and O', B', Q[2N], ..., Q[N] at the bottom.
 * - ARC: the stroke is only at the arc.
 *   The arc is approximated by the polyline P[k] and Q[k] = P[k] + d[k] Np[k] is the point where the inward miter vector Np[k]
 *   reaches the boundary of the sector, whose component perpendicular to the adjacent edges is 1.
 *   The boundary is the axis y = 0 (h <= w, the half central angle >= PI / 2), the axis x = 0 (w < h, P[k] is not below
 *   the horizontal diameter) or the straight side AO (otherwise). Q[N] is O if h <= w.
 *   The sector is triangulated into the strip P[k], P[k + 1], Q[k + 1], Q[k] and the rest at the bottom:
 *   the pentagon P[k], P[k + 1], Q[k + 1], O, Q[k] where Q[k] is on AO and Q[k + 1] is on the axis (the other half is symmetric).
 *   Q[0] = A is on AO, so the pentagon is at k = 0 if no other Q[k] is on AO.
 *   The bottom has no stroke and no anti-aliasing.
 * - BOTTOM: the stroke is only at the straight sides.
 *   The polygon P[0], ..., P[2N], O is triangulated into the two triangle fans from O, one for P[0], ..., P[N]
 *   and the other for P[N], ..., P[2N]. The clipping of P[k] is 1 - d[k] * fd, where d[k] is the distance from
 *   the straight sides, and the two quads O', A', A, O and O', B', B, O are added for the anti-aliasing.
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
		const n = EShapeDefaults.CIRCLE_SEGMENT_COUNT >> 2;
		const m = 2 * n + 1;
		const nv = 4 * (m - 1) + 2 * (n + 4);
		const ni = 4 * n + 2 * (n + 2);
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
	 *
	 * The strip P[k], P[k + 1], Q[k + 1], Q[k] is triangulated by the diagonal P[k]Q[k + 1] in the left half
	 * and by Q[k]P[k + 1] in the right half unless the quad is concave there. P is replaced with R,
	 * the point shifted outward for the anti-aliasing.
	 * Each quad owns its vertices so that the lengths are exact at the outline.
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

		// The rest of the sector. No stroke and no anti-aliasing at the straight sides.
		const co = 1 - dO * fd;
		if (0 <= ko) {
			// Pentagon: Q[k], Q[k + 1], O for the left quad k = ko and the mirrored quad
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
	 * Precondition:
	 * * 0 < w
	 * * 0 < h
	 * * Stroke on the arc and the bottom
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
		// TODO:
		this.pad(0, 0, nv, ni, 0);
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
