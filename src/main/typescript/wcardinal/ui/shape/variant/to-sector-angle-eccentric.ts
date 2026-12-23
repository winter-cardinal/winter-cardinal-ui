/*
 * Copyright (C) 2019-2026 Toshiba Corporation
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Converts the half central angle in [0, PI] of sectors to the eccentric angle of the arc end points
 * of the sector whose arc is on the ellipse with the semi-axes (w, h).
 * The result is in [0, PI] and is greater than PI / 2 if the half central angle is greater than PI / 2.
 */
export const toSectorAngleEccentric = (w: number, h: number, theta: number): number => {
	const hpi = Math.PI * 0.5;
	const dtheta = hpi - theta;
	if (Math.abs(dtheta) <= Math.PI * 0.25) {
		return hpi - Math.atan2(w * Math.sin(dtheta), h * Math.cos(dtheta));
	}
	return Math.atan2(h * Math.sin(theta), w * Math.cos(theta));
};
