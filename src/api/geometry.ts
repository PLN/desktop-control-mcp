// Geometry shared by every layer. Coordinates are integers in the space the caller names (§6.1).

export interface Point { x: number; y: number }
export interface Delta { dx: number; dy: number }
export interface Size { width: number; height: number }
export interface Rect extends Point, Size {}
