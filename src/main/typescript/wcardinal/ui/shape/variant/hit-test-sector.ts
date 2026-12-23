/*
 * Copyright (C) 2019-2026 Toshiba Corporation
 * SPDX-License-Identifier: Apache-2.0
 */

import type { EShape } from "../e-shape";
import { EShapeFillDirection } from "../e-shape-fill-direction";
import { EShapeStrokeSide } from "../e-shape-stroke-side";
import { toSectorAngleCentric } from "./to-sector-angle-centric";
import { toSectorAngleEccentric } from "./to-sector-angle-eccentric";

/**
 * Tests whether the point is in the sector shrunk by `sa` at the arc and by `ss` at the straight sides.
 * If the sector is wider than the semi-ellipse, the sector is the union of the half planes of the straight sides
 * and the straight sides are joined around the apex. Otherwise, it is the intersection of them.
 *
 * @param st - The sine of the half central angle
 * @param ct - The cosine of the half central angle
 */
const isInSector = (
	x: number,
	y: number,
	ax: number,
	ay: number,
	st: number,
	ct: number,
	sa: number,
	ss: number
): boolean => {
	const wx = ax - sa;
	const wy = ay - sa;
	if (wx <= 0 || wy <= 0) {
		return false;
	}
	const ex = x * wy;
	const ey = y * wx;
	if (wx * wy * wx * wy < ex * ex + ey * ey) {
		return false;
	}
	const ay1 = st * y;
	const left = -ct * x + ay1 <= -ss;
	const right = ct * x + ay1 <= -ss;
	if (ct < 0) {
		// Restore the arc-facing cone of a reflex sector outside the round join at O.
		// With r = |OA| = |OB| > 0, A = (-r*st, -r*ct) and B = (r*st, -r*ct):
		// 0 <= dot(O-A, P-O) = r*(st*x + ct*y) && 0 <= dot(O-B, P-O) = r*(-st*x + ct*y).
		// Dividing by r, both being nonnegative means st*x <= ct*y && -st*x <= ct*y.
		// These combine to |st*x| <= ct*y.
		return left || right || (Math.abs(st * x) <= ct * y && ss * ss <= x * x + y * y);
	} else {
		return left && right;
	}
};

/**
 * Tests the fill, which is relative to the bounding box [-bx, +bx] x [-ay, +by] of the sector.
 */
const hitTestSectorFill = (
	shape: EShape,
	x: number,
	y: number,
	bx: number,
	ay: number,
	by: number
): boolean => {
	const fill = shape.fill;
	if (fill.enable) {
		const percent = Math.max(0, Math.min(1, fill.percent));
		if (1 <= percent) {
			return true;
		}

		const height = ay + by;
		switch (fill.direction) {
			case EShapeFillDirection.TOP:
				return y + ay <= percent * height;
			case EShapeFillDirection.RIGHT:
				return (1 - percent) * (2 * bx) <= x + bx;
			case EShapeFillDirection.BOTTOM:
				return (1 - percent) * height <= y + ay;
			case EShapeFillDirection.LEFT:
				return x + bx <= percent * (2 * bx);
		}
	}
	return false;
};

export const hitTestSector = (
	shape: EShape,
	x: number,
	y: number,
	ax: number,
	ay: number,
	sw: number,
	ss: number
): boolean => {
	const ca = toSectorAngleCentric(shape.angle);
	if (ca <= 0 || ax <= 0 || ay <= 0) {
		return false;
	}

	// At a full turn, the arc covers the whole ellipse and the straight sides overlap.
	const ea = toSectorAngleEccentric(ax, ay, ca);
	const bx = Math.PI * 0.5 <= ea ? ax : ax * Math.sin(ea);
	const by = Math.max(0, -ay * Math.cos(ea));
	const st = Math.sin(ca);
	const ct = Math.cos(ca);
	const fill = shape.fill;
	const strokeSide = shape.stroke.side;
	const strokeSideArc = (strokeSide & EShapeStrokeSide.NOT_BOTTOM) !== 0;
	const strokeSideBottom = (strokeSide & EShapeStrokeSide.BOTTOM) !== 0;
	const strokeWidth = strokeSideArc || strokeSideBottom ? sw : 0;
	if ((fill.enable || 0 < strokeWidth) && isInSector(x, y, ax, ay, st, ct, 0, 0)) {
		if (fill.enable && hitTestSectorFill(shape, x, y, bx, ay, by)) {
			return true;
		}
		if (0 < strokeWidth) {
			const s = strokeWidth * ss;
			const arc = strokeSideArc ? s : 0;
			const sides = strokeSideBottom ? s : 0;
			if (!isInSector(x, y, ax, ay, st, ct, arc, sides)) {
				return true;
			}
		}
	}
	return false;
};
