/*
 * Copyright (C) 2019-2026 Toshiba Corporation
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Converts the central angle of a sector to the half central angle in [0, PI].
 */
export const toSectorAngleCentric = (angle: number): number => {
	return Math.max(0, Math.min(Math.PI, 0.5 * angle));
};
