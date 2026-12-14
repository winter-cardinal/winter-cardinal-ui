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
 *   For a circle and a semi-ellipse, Q[k] are the points on the axis, which gives the exact sector with the strip only.
 *   For the other ellipses, Q[k] are on the medial axis as ARC and BOTTOM, and the two polygons
 *   O, Q[0], ..., Q[N] and O, Q[2N], ..., Q[N] are added at the bottom without the stroke and the anti-aliasing.
 * - BOTTOM: the stroke is only at the straight sides.
 *   It is the same as a polygon. Two triangle fans from C cover the area between the arc and the segments CA and CB,
 *   and two quads O', A', A, C and O', B', B, C cover the rest.
 */
export class EShapeSectorTriangulatedImpl implements EShapeSectorTriangulated {
	/** The ratio of the outer edge, where the clipping is 1, to the edge of the anti-aliasing */
	protected static readonly SCALE = 1.1;

	// Work arrays shared by all the instances because they are used only in a single synchronous triangulation.
	// All of them are indexed by k, which is in [0, 2N].
	/** P: the points on the arc */
	protected static readonly WORK_ARC_X: number[] = [];
	protected static readonly WORK_ARC_Y: number[] = [];
	/** The lengths of the polyline P[0], ..., P[k] */
	protected static readonly WORK_ARC_L: number[] = [];
	/** The unit inward normals of the arc */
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

		// If the half central angle is almost PI, the gap between the straight sides is invisible.
		// So the sector is the whole ellipse without the straight sides.
		if (Math.abs(Math.PI - ca) <= 1e-4) {
			this.updateFull(ax, ay, n, Math.sign(sx), Math.sign(sy), ssa || !ssb, nv, ni);
			return;
		}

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
			this.updateArc(ax, ay, n, ea, sea, cea, oa, st, ct, fx, fy, gx, gy, nv, ni);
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
	 * Fills the whole ellipse, which has no straight sides.
	 * Q on the axis gives the exact ellipse with the strip only.
	 *
	 * If isStroked is false, that is, only the straight sides are stroked, there is nothing to stroke.
	 * So the clippings are zero, which gives the filled ellipse with a hard edge without the stroke
	 * as the arc of the other sectors in the same case.
	 */
	protected updateFull(
		w: number,
		h: number,
		n: number,
		gx: number,
		gy: number,
		isStroked: boolean,
		nv: number,
		ni: number
	): void {
		const m = 2 * n + 1;
		this.computeArcPoints(w, h, n, Math.PI, 0, -1);
		this.computeArcNormals(w, h, n);
		const dmax = this.computeMedialPoints(w, h, n, 0, -1, false);
		if (dmax <= 0) {
			this.updateEmpty(w, h, nv, ni);
			return;
		}

		const boundary = this._boundary;
		boundary[0] = -w;
		boundary[1] = -h;
		boundary[2] = +w;
		boundary[3] = +h;

		const fd = 1 / dmax;
		const fs = (EShapeSectorTriangulatedImpl.SCALE - 1) * dmax;
		this.computeRimPoints(n, fs, 0, -1, false);

		const fx = 1 / w;
		const fy = 0.5 / h;
		this._uvOffsetY = 0.5;
		this.writeStrip(m, fd, fx, fy, gx, gy);
		const iv = 4 * (m - 1);
		if (!isStroked) {
			for (let i = 0; i < iv; ++i) {
				this._clippings[i] = 0;
			}
		}
		this.pad(iv, 6 * (m - 1), nv, ni, fd);
	}

	/**
	 * Fills the sector whose stroke is only at the arc.
	 *
	 * - capped: the polygons are added at the bottom to cover the sector with the hard straight sides
	 * - chained: Q is on the medial axis. Otherwise, Q is on the axis x = 0 (w <= h) or y = 0 (h < w)
	 *
	 * For a circle and a semi-ellipse, Q on the axis gives the exact sector.
	 */
	protected updateArc(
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
		const m = 2 * n + 1;
		const isExact = Math.abs(w - h) <= 1e-9 * w || Math.PI * 0.5 === ea;
		const capped = !isExact;

		this.computeArcPoints(w, h, n, ea, sea, cea);
		this.computeArcNormals(w, h, n);
		let dmax = this.computeMedialPoints(w, h, n, st, ct, capped);
		let dapex = 0;
		if (capped) {
			// The distance field of the arc must cover O, which is the farthest point from the arc,
			// because the clipping in the polygons at the bottom is interpolated from the arc to O.
			// The nearest point on the arc from O is the end point only if the arc is shorter than the semi-ellipse.
			dapex = h <= w ? h : Math.PI * 0.5 <= ea ? w : oa;
			dmax = Math.max(dmax, dapex);
		}
		if (dmax <= 0) {
			this.updateEmpty(w, h, nv, ni);
			return;
		}

		const fd = 1 / dmax;
		const fs = (EShapeSectorTriangulatedImpl.SCALE - 1) * dmax;
		this.computeRimPoints(n, fs, st, ct, false);

		// Strip: 4 * (m - 1) vertices and 2 * 3 * (m - 1) indices
		this.writeStrip(m, fd, fx, fy, gx, gy);
		let iv = 4 * (m - 1);
		let ii = 6 * (m - 1);

		// Polygons at the bottom: left (sign = -1) and right (sign = +1)
		if (capped) {
			const co = Math.max(0, 1 - dapex * fd);
			for (let sign = -1; sign <= 1; sign += 2) {
				const count = this.writeCapPolygon(iv, ii, sign, n, w, co, fd, fx, fy, gx, gy);
				iv += count;
				ii += 3 * (count - 2);
			}
		}

		this.pad(iv, ii, nv, ni, fd);
	}

	/**
	 * Fills the sector whose straight sides are the outline, which has the stroke and the anti-aliasing.
	 * Q is on the medial axis.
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
		const m = 2 * n + 1;

		this.computeArcPoints(w, h, n, ea, sea, cea);
		this.computeArcNormals(w, h, n);
		const dmax = this.computeMedialPoints(w, h, n, st, ct, true);
		if (dmax <= 0) {
			this.updateEmpty(w, h, nv, ni);
			return;
		}

		const fd = 1 / dmax;
		const fs = (EShapeSectorTriangulatedImpl.SCALE - 1) * dmax;
		this.computeRimPoints(n, fs, st, ct, true);

		// Strip: 4 * (m - 1) vertices and 2 * 3 * (m - 1) indices
		this.writeStrip(m, fd, fx, fy, gx, gy);
		let iv = 4 * (m - 1);
		let ii = 6 * (m - 1);

		// Polygons at the bottom: left (sign = -1) and right (sign = +1)
		for (let sign = -1; sign <= 1; sign += 2) {
			const count = this.writeSidePolygon(
				iv,
				ii,
				sign,
				n,
				w,
				oa,
				st,
				ct,
				fs,
				fd,
				fx,
				fy,
				gx,
				gy
			);
			iv += count;
			ii += 3 * (count - 2);
		}

		this.pad(iv, ii, nv, ni, fd);
	}

	/**
	 * Computes P[k], the points on the arc, in the work arrays.
	 *
	 * The sine and cosine of the angle are updated by the rotation to avoid calling Math.sin and Math.cos in the loop.
	 * The points are symmetric with respect to the axis x = 0, so only the left half is computed
	 * and the right half is mirrored from it.
	 */
	protected computeArcPoints(
		w: number,
		h: number,
		n: number,
		ea: number,
		sea: number,
		cea: number
	): void {
		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const da = ea / n;
		const cda = Math.cos(da);
		const sda = Math.sin(da);
		let s = -sea;
		let c = cea;
		for (let k = 0; k <= n; ++k) {
			// Use the exact values at the center to prevent the accumulation of the errors.
			if (k === n) {
				s = 0;
				c = 1;
			}
			px[k] = w * s;
			py[k] = -h * c;

			// Rotate by da
			const ns = s * cda + c * sda;
			c = c * cda - s * sda;
			s = ns;
		}
		for (let k = 0; k < n; ++k) {
			px[m - 1 - k] = -px[k];
			py[m - 1 - k] = py[k];
		}
	}

	/**
	 * Computes the unit inward normals of the arc, the speeds of the arc, and the lengths of the polyline at P[k].
	 *
	 * The normal at P is Np = (-h x / w, -w y / h), whose magnitude is the speed of the arc.
	 * The lengths are the ones of the polyline, which is the actual outline, so that they are exact at clipping = 1.
	 */
	protected computeArcNormals(w: number, h: number, n: number): void {
		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const speeds = EShapeSectorTriangulatedImpl.WORK_SPEED;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const hw = h / w;
		const wh = w / h;
		let l = 0;
		for (let k = 0; k <= n; ++k) {
			const dx = -hw * px[k];
			const dy = -wh * py[k];
			const speed = Math.sqrt(dx * dx + dy * dy);
			nx[k] = dx / speed;
			ny[k] = dy / speed;
			speeds[k] = speed;
			if (0 < k) {
				const ex = px[k] - px[k - 1];
				const ey = py[k] - py[k - 1];
				l += Math.sqrt(ex * ex + ey * ey);
			}
			ls[k] = l;
		}
		for (let k = 0; k < n; ++k) {
			const j = m - 1 - k;
			nx[j] = -nx[k];
			ny[j] = ny[k];
			speeds[j] = speeds[k];
			ls[j] = 2 * ls[n] - ls[k];
		}
	}

	/**
	 * Computes Q[k], the points on the normals, and their distances from P[k], and returns the maximum distance.
	 *
	 * If chained is true, Q is the point on the medial axis, that is, the point on the normal
	 * whose distance to the arc is equal to the distance to the straight sides.
	 * The distance delta is obtained from delta = -(n . P) - delta (n . normal) for the outward unit normals n of the sides,
	 * or from |P + delta * normal| = delta where the nearest point of the side is the apex.
	 * The clamps keep Q on the same side of the axis x = 0 as P and before the center of curvature,
	 * otherwise adjacent normals cross each other, which happens for tall ellipses.
	 *
	 * Otherwise, the normal is extended until it reaches x = 0 if w <= h, otherwise y = 0.
	 */
	protected computeMedialPoints(
		w: number,
		h: number,
		n: number,
		st: number,
		ct: number,
		chained: boolean
	): number {
		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const speeds = EShapeSectorTriangulatedImpl.WORK_SPEED;
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const u = w <= h ? w / h : h / w;
		let dmax = 0;
		for (let k = 0; k <= n; ++k) {
			const x = px[k];
			const y = py[k];
			const nnx = nx[k];
			const nny = ny[k];
			const speed = speeds[k];

			let delta = Infinity;
			if (chained) {
				const da = 1 + -ct * nnx + st * nny;
				if (1e-9 < da) {
					let dline = (ct * x - st * y) / da;
					// If the foot of the perpendicular from Q to the straight side is beyond the apex O,
					// the nearest point of the straight side is O, which happens if the sector is wider than the semi-ellipse.
					// Then the distance from Q to O is equal to the one to the arc: |P + delta * normal| = delta.
					const dot = x * nnx + y * nny;
					if (ct < 0 && dot < 0 && -st * (x + dline * nnx) - ct * (y + dline * nny) < 0) {
						dline = -(x * x + y * y) / (2 * dot);
					}
					delta = Math.min(delta, dline);
				}
				// The straight side on the opposite side is not the nearest if the sector is wider than the semi-ellipse.
				const db = 1 + ct * nnx + st * nny;
				if (0 <= ct && 1e-9 < db) {
					delta = Math.min(delta, (-ct * x - st * y) / db);
				}
				if (k !== n && 1e-12 < Math.abs(nnx)) {
					delta = Math.min(delta, -x / nnx);
				}
				// The arc has the same distance from the major axis of a wide ellipse, which is the medial axis of the arc.
				if (h < w && 1e-12 < Math.abs(nny) && y * nny < 0) {
					delta = Math.min(delta, -y / nny);
				}
				delta = Math.max(0, Math.min(delta, (speed * speed * speed) / (w * h)));
			}

			// The distance between P and Q
			let d: number;
			if (Number.isFinite(delta)) {
				d = delta;
			} else {
				d = u * speed;
			}
			qx[k] = x + d * nnx;
			qy[k] = y + d * nny;
			qd[k] = d;
			dmax = Math.max(dmax, d);
		}
		for (let k = 0; k < n; ++k) {
			const j = m - 1 - k;
			qx[j] = -qx[k];
			qy[j] = qy[k];
			qd[j] = qd[k];
		}
		return dmax;
	}

	/**
	 * Computes R[k], the points on the arc shifted outward by fs.
	 * If the straight sides are the outline, the end points are shifted
	 * to the intersections of the shifted arc and the shifted straight sides.
	 */
	protected computeRimPoints(
		n: number,
		fs: number,
		st: number,
		ct: number,
		sided: boolean
	): void {
		const m = 2 * n + 1;
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const nx = EShapeSectorTriangulatedImpl.WORK_NORMAL_X;
		const ny = EShapeSectorTriangulatedImpl.WORK_NORMAL_Y;
		const rx = EShapeSectorTriangulatedImpl.WORK_RIM_X;
		const ry = EShapeSectorTriangulatedImpl.WORK_RIM_Y;
		for (let k = 0; k < m; ++k) {
			let x = px[k] - fs * nx[k];
			let y = py[k] - fs * ny[k];
			if (sided && (k === 0 || k === m - 1)) {
				const sign = k === 0 ? -1 : +1;

				// The miter of the outward normal of the arc (n1) and that of the straight side (n2)
				const n1x = -nx[k];
				const n1y = -ny[k];
				const n2x = sign * ct;
				const n2y = st;
				const miter = fs / Math.max(1 + n1x * n2x + n1y * n2y, 0.05);
				x = px[k] + miter * (n1x + n2x);
				y = py[k] + miter * (n1y + n2y);
			}
			rx[k] = x;
			ry[k] = y;
		}
	}

	/**
	 * Writes the strip P[k], P[k + 1], Q[k + 1], Q[k] with the vertices R[k], Q[k], R[k + 1] and Q[k + 1].
	 *
	 * Each quad owns its vertices. The length in a quad is the length at P[k] plus the projection
	 * to the chord P[k]P[k + 1], which is exact at clipping = 1 where the chord is the outline.
	 */
	protected writeStrip(
		m: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): void {
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const rx = EShapeSectorTriangulatedImpl.WORK_RIM_X;
		const ry = EShapeSectorTriangulatedImpl.WORK_RIM_Y;
		const scale = EShapeSectorTriangulatedImpl.SCALE;
		const indices = this._indices;
		const hm = (m - 1) >> 1;
		let iv = 0;
		let ii = 0;
		for (let k = 0; k < m - 1; ++k) {
			const x0 = px[k];
			const y0 = py[k];
			const l0 = ls[k];
			const dl = ls[k + 1] - l0;
			const fl = 0 < dl ? 1 / dl : 0;
			const ex = (px[k + 1] - x0) * fl;
			const ey = (py[k + 1] - y0) * fl;

			const r0x = rx[k];
			const r0y = ry[k];
			const q0x = qx[k];
			const q0y = qy[k];
			const r1x = rx[k + 1];
			const r1y = ry[k + 1];
			const q1x = qx[k + 1];
			const q1y = qy[k + 1];
			const lr0 = l0 + (r0x - x0) * ex + (r0y - y0) * ey;
			const lq0 = l0 + (q0x - x0) * ex + (q0y - y0) * ey;
			const lr1 = l0 + (r1x - x0) * ex + (r1y - y0) * ey;
			const lq1 = l0 + (q1x - x0) * ex + (q1y - y0) * ey;
			const cq0 = 1 - qd[k] * fd;
			const cq1 = 1 - qd[k + 1] * fd;
			this.writeVertex(iv, r0x, r0y, lr0, scale, fd, fx, fy, gx, gy);
			this.writeVertex(iv + 1, q0x, q0y, lq0, cq0, fd, fx, fy, gx, gy);
			this.writeVertex(iv + 2, r1x, r1y, lr1, scale, fd, fx, fy, gx, gy);
			this.writeVertex(iv + 3, q1x, q1y, lq1, cq1, fd, fx, fy, gx, gy);
			// The diagonal must start from the reflex vertex at the end. Q[0] = A (or Q[2N] = B) is the reflex vertex
			// because R[0] is on the tangent of the medial axis, which is convex toward the arc.
			// So the diagonal is Q[k]R[k + 1] in the left half and R[k]Q[k + 1] in the right half.
			if (k < hm) {
				indices[ii++] = iv;
				indices[ii++] = iv + 2;
				indices[ii++] = iv + 1;
				indices[ii++] = iv + 2;
				indices[ii++] = iv + 3;
				indices[ii++] = iv + 1;
			} else {
				indices[ii++] = iv;
				indices[ii++] = iv + 2;
				indices[ii++] = iv + 3;
				indices[ii++] = iv;
				indices[ii++] = iv + 3;
				indices[ii++] = iv + 1;
			}
			iv += 4;
		}
	}

	/**
	 * Writes the polygon O', R[end], Q[end], ..., Q[N] where the end is 0 for the left (sign = -1)
	 * and 2N for the right (sign = +1). The straight side OA (or OB) is the outline of the polygon.
	 * Returns the number of the written vertices.
	 *
	 * The chain of Q ends at the first point on the axis because the following points go back along the axis.
	 * Q is not always on the medial axis where it is clamped,
	 * so the clipping must not be less than the one of the arc.
	 *
	 * The clipping and the length are computed from the straight side:
	 * the outward unit normal is (sign * ct, st) and the length is oa + arc + (-st, sign * ct) . p.
	 */
	protected writeSidePolygon(
		iv: number,
		ii: number,
		sign: number,
		n: number,
		w: number,
		oa: number,
		st: number,
		ct: number,
		fs: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): number {
		const m = 2 * n + 1;
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const rx = EShapeSectorTriangulatedImpl.WORK_RIM_X;
		const ry = EShapeSectorTriangulatedImpl.WORK_RIM_Y;
		const l0 = oa + EShapeSectorTriangulatedImpl.WORK_ARC_L[m - 1];
		const px = EShapeSectorTriangulatedImpl.WORK_POLY_X;
		const py = EShapeSectorTriangulatedImpl.WORK_POLY_Y;
		const eps = 1e-9 * w;
		const end = sign < 0 ? 0 : m - 1;

		// O' must be above the end point. Otherwise, the outline of the polygon is reversed,
		// which happens if the sector is almost the whole ellipse.
		const yo = Math.min(fs / st, ct < 0 ? -oa * ct : Infinity);

		const put = (pos: number, x: number, y: number, floor: number): void => {
			this.writeSideVertex(iv + pos, x, y, floor, sign, st, ct, l0, fd, fx, fy, gx, gy);
			px[pos] = x;
			py[pos] = y;
		};

		let count = 0;
		put(count++, 0, yo, -Infinity);
		put(count++, rx[end], ry[end], -Infinity);

		// T: where Q is clamped, the clipping of the side reaches the floor at T on the axis before Q.
		// Without T, the clipping on the axis is not linear and a dent appears at O.
		let tail = -1;

		// If the sector is wider than the semi-ellipse, the chain of Q goes along the major axis of a wide ellipse
		// to the center of curvature and comes back. Only the first and the last points on the major axis are used,
		// and the polygon is not a star-shaped polygon from O' any more.
		let isSkipped = false;
		for (let j = 0; j <= n; ++j) {
			const k = sign < 0 ? j : m - 1 - j;
			const isOnAxis = Math.abs(qx[k]) <= eps;

			// The clipping on the axis above O is determined by the distance from O
			// if the sector is wider than the semi-ellipse.
			const ty = ct < 0 ? -qd[k] : -qd[k] / st;
			if (isOnAxis && qy[k] < ty - eps) {
				put(count++, 0, ty, 1 - qd[k] * fd);
				tail = k;
				break;
			}

			if (
				ct < 0 &&
				0 < j &&
				j < n &&
				Math.abs(qy[k]) <= eps &&
				Math.abs(qy[sign < 0 ? j - 1 : m - j]) <= eps &&
				Math.abs(qy[sign < 0 ? j + 1 : m - 2 - j]) <= eps
			) {
				isSkipped = true;
				continue;
			}

			put(count++, qx[k], qy[k], 1 - qd[k] * fd);
			if (isOnAxis) {
				break;
			}
		}

		if (0 <= tail) {
			// The last triangle of the polygon with T is (Q[end - 1], Q, T), where Q is the point on the axis
			this.writeFan(ii, iv, count);
			put(count, qx[tail], qy[tail], 1 - qd[tail] * fd);
			const indices = this._indices;
			const i = ii + 3 * (count - 2);
			indices[i] = iv + count - 2;
			indices[i + 1] = iv + count;
			indices[i + 2] = iv + count - 1;
			return count + 1;
		}
		if (isSkipped) {
			this.writeEars(ii, iv, count, eps * w);
		} else {
			this.writeFan(ii, iv, count);
		}
		return count;
	}

	/**
	 * Writes the indices of the triangles of the polygon whose vertices are in the work arrays
	 * WORK_POLY_X and WORK_POLY_Y in order, by clipping the ears.
	 * The number of the written indices is 3 * (count - 2).
	 *
	 * @param tol - The tolerance of the cross products, with which the degenerated triangles are treated as ears
	 */
	protected writeEars(ii: number, iv: number, count: number, tol: number): void {
		const px = EShapeSectorTriangulatedImpl.WORK_POLY_X;
		const py = EShapeSectorTriangulatedImpl.WORK_POLY_Y;
		const list = EShapeSectorTriangulatedImpl.WORK_POLY_L;
		const indices = this._indices;
		let area = 0;
		for (let i = 0, j = count - 1; i < count; j = i++) {
			area += px[j] * py[i] - px[i] * py[j];
		}
		const s = area < 0 ? -1 : 1;
		for (let i = 0; i < count; ++i) {
			list[i] = i;
		}
		let remaining = count;
		while (3 < remaining) {
			let ear = 0;
			for (let i = 0; i < remaining; ++i) {
				const a = list[0 < i ? i - 1 : remaining - 1];
				const b = list[i];
				const c = list[i + 1 < remaining ? i + 1 : 0];
				if (s * this.cross(px, py, a, b, c) < -tol) {
					continue;
				}
				let isEmpty = true;
				for (let j = 0; j < remaining; ++j) {
					const v = list[j];
					if (
						v !== a &&
						v !== b &&
						v !== c &&
						tol < s * this.cross(px, py, a, b, v) &&
						tol < s * this.cross(px, py, b, c, v) &&
						tol < s * this.cross(px, py, c, a, v)
					) {
						isEmpty = false;
						break;
					}
				}
				if (isEmpty) {
					ear = i;
					break;
				}
			}
			indices[ii++] = iv + list[0 < ear ? ear - 1 : remaining - 1];
			indices[ii++] = iv + list[ear];
			indices[ii++] = iv + list[ear + 1 < remaining ? ear + 1 : 0];
			for (let i = ear + 1; i < remaining; ++i) {
				list[i - 1] = list[i];
			}
			--remaining;
		}
		indices[ii++] = iv + list[0];
		indices[ii++] = iv + list[1];
		indices[ii++] = iv + list[2];
	}

	/**
	 * Returns the cross product of (b - a) and (c - a).
	 */
	protected cross(px: number[], py: number[], a: number, b: number, c: number): number {
		return (px[b] - px[a]) * (py[c] - py[a]) - (py[b] - py[a]) * (px[c] - px[a]);
	}

	/**
	 * Writes the polygon O, Q[end], ..., Q[N] where the end is 0 for the left (sign = -1)
	 * and 2N for the right (sign = +1). The straight sides are hard edges without the stroke.
	 * Returns the number of the written vertices.
	 *
	 * The clipping of O is given by co, and the length of O is the one of the end point.
	 */
	protected writeCapPolygon(
		iv: number,
		ii: number,
		sign: number,
		n: number,
		w: number,
		co: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): number {
		const m = 2 * n + 1;
		const qx = EShapeSectorTriangulatedImpl.WORK_MEDIAL_X;
		const qy = EShapeSectorTriangulatedImpl.WORK_MEDIAL_Y;
		const qd = EShapeSectorTriangulatedImpl.WORK_MEDIAL_D;
		const ls = EShapeSectorTriangulatedImpl.WORK_ARC_L;
		const eps = 1e-9 * w;
		const end = sign < 0 ? 0 : m - 1;

		this.writeVertex(iv, 0, 0, ls[end], co, fd, fx, fy, gx, gy);
		let count = 1;
		for (let j = 0; j <= n; ++j) {
			const k = sign < 0 ? j : m - 1 - j;
			const clipping = 1 - qd[k] * fd;
			this.writeVertex(iv + count++, qx[k], qy[k], ls[k], clipping, fd, fx, fy, gx, gy);
			if (Math.abs(qx[k]) <= eps) {
				break;
			}
		}
		this.writeFan(ii, iv, count);
		return count;
	}

	/**
	 * The clipping is 1 - (the distance from the straight side) / d where d is the distance from C to OA (or OB).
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
		const yc = h / (1 + st);
		const fd = (1 + st) / (h * st);
		const fs = (EShapeSectorTriangulatedImpl.SCALE - 1) / fd;

		this.computeArcPoints(w, h, n, ea, sea, cea);
		this.computeArcNormals(w, h, n);

		// The length of O, which is the same as the one of writeSidePolygon: |OA| + the length of the arc
		const l0 = Math.sqrt(bx * bx + by * by) + EShapeSectorTriangulatedImpl.WORK_ARC_L[2 * n];

		// Triangle fans from C to the arc: left (sign = -1) and right (sign = +1)
		let iv = 0;
		let ii = 0;
		for (let sign = -1; sign <= 1; sign += 2) {
			const count = this.writeBottomFan(iv, ii, sign, n, yc, l0, st, ct, fd, fx, fy, gx, gy);
			iv += count;
			ii += 3 * (count - 2);
		}

		// Quads at the bottom: O', A', A, C and O', B', B, C
		for (let sign = -1; sign <= 1; sign += 2) {
			const count = this.writeBottomQuad(
				iv,
				ii,
				sign,
				bx,
				by,
				yc,
				l0,
				fs,
				st,
				ct,
				fd,
				fx,
				fy,
				gx,
				gy
			);
			iv += count;
			ii += 3 * (count - 2);
		}

		this.pad(iv, ii, nv, ni, fd);
	}

	/**
	 * Writes the triangle fan from C to the arc of the left half (sign = -1) or the right half (sign = +1).
	 * Returns the number of the written vertices.
	 *
	 * The clipping is 1 + fd * (n . p) where n is the outward unit normal of the straight side,
	 * and the length is l0 + (-st, sign * ct) . p, which is the same as the one of writeSidePolygon
	 * so that the dashes of the straight sides do not depend on the stroke side.
	 */
	protected writeBottomFan(
		iv: number,
		ii: number,
		sign: number,
		n: number,
		yc: number,
		l0: number,
		st: number,
		ct: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): number {
		const px = EShapeSectorTriangulatedImpl.WORK_ARC_X;
		const py = EShapeSectorTriangulatedImpl.WORK_ARC_Y;

		let count = 0;
		this.writeSideVertex(iv + count++, 0, -yc, 0, sign, st, ct, l0, fd, fx, fy, gx, gy);
		for (let j = 0; j <= n; ++j) {
			const k = sign < 0 ? j : n + j;
			this.writeSideVertex(
				iv + count++,
				px[k],
				py[k],
				0,
				sign,
				st,
				ct,
				l0,
				fd,
				fx,
				fy,
				gx,
				gy
			);
		}
		this.writeFan(ii, iv, count);
		return count;
	}

	/**
	 * Writes the quad O', A', A, C (sign = -1) or O', B', B, C (sign = +1) at the bottom.
	 * O' is shifted outward by fs / st, and A' (B') is shifted outward by fs perpendicular to the straight side.
	 * Returns the number of the written vertices.
	 */
	protected writeBottomQuad(
		iv: number,
		ii: number,
		sign: number,
		bx: number,
		by: number,
		yc: number,
		l0: number,
		fs: number,
		st: number,
		ct: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): number {
		// O' must be above A, which is below O if the sector is almost the whole ellipse
		const yo = Math.min(fs / st, by < 0 ? -by : Infinity);
		this.writeSideVertex(iv, 0, yo, 0, sign, st, ct, l0, fd, fx, fy, gx, gy);
		this.writeSideVertex(
			iv + 1,
			sign * (bx + fs * ct),
			-by + fs * st,
			0,
			sign,
			st,
			ct,
			l0,
			fd,
			fx,
			fy,
			gx,
			gy
		);
		this.writeSideVertex(iv + 2, sign * bx, -by, 0, sign, st, ct, l0, fd, fx, fy, gx, gy);
		this.writeSideVertex(iv + 3, 0, -yc, 0, sign, st, ct, l0, fd, fx, fy, gx, gy);
		this.writeFan(ii, iv, 4);
		return 4;
	}

	// ----------------------------------------------------------------------------------------
	// Writers
	// ----------------------------------------------------------------------------------------

	/**
	 * Writes a vertex whose clipping and length are computed from the straight side of the sign.
	 * The clipping is 1 + fd * (n . p) where n = (sign * ct, st) is the outward unit normal of the straight side,
	 * which is not less than the given floor, and the length is l0 + (-st, sign * ct) . p.
	 *
	 * If the vertex is inside and behind the apex of the straight side, that is, (sign * st, -ct) . p < 0,
	 * the nearest point of the straight side is the apex O, so the clipping is 1 - fd * |p|.
	 * It happens only if the sector is wider than the semi-ellipse.
	 */
	protected writeSideVertex(
		vertex: number,
		x: number,
		y: number,
		floor: number,
		sign: number,
		st: number,
		ct: number,
		l0: number,
		fd: number,
		fx: number,
		fy: number,
		gx: number,
		gy: number
	): void {
		const length = l0 - st * x + sign * ct * y;
		let clipping = 1 + fd * (sign * ct * x + st * y);
		if (clipping < 1 && sign * st * x - ct * y < 0) {
			clipping = 1 - fd * Math.sqrt(x * x + y * y);
		}
		this.writeVertex(vertex, x, y, length, Math.max(floor, clipping), fd, fx, fy, gx, gy);
	}

	/**
	 * Writes the indices of a triangle fan from the first vertex.
	 * The number of the written indices is 3 * (count - 2).
	 */
	protected writeFan(ii: number, iv: number, count: number): void {
		const indices = this._indices;
		for (let i = 1; i < count - 1; ++i) {
			indices[ii++] = iv;
			indices[ii++] = iv + i;
			indices[ii++] = iv + i + 1;
		}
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
		vertex: number,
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
		const vertex2 = vertex << 1;
		this._vertices[vertex2] = gx * x;
		this._vertices[vertex2 + 1] = gy * y;
		this._distances[vertex] = fd;
		this._lengths[vertex] = length;
		this._clippings[vertex] = clipping;
		this._uvs[vertex2] = 0.5 * (x * fx + 1);
		this._uvs[vertex2 + 1] = this._uvOffsetY + y * fy;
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
