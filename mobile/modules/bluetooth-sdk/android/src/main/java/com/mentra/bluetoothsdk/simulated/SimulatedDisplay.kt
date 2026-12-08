package com.mentra.bluetoothsdk.simulated

/** Canvas and text-grid capabilities exposed to a simulated device profile. */
data class SimulatedDisplay(
    val width: Int = 500,
    val height: Int = 220,
    val lineHeight: Int = 20,
    val charWidth: Int = 10,
) {
    init {
        require(width > 0) { "Simulated display width must be positive" }
        require(height > 0) { "Simulated display height must be positive" }
        require(lineHeight in 1..height) { "Simulated line height must fit the display height" }
        require(charWidth in 1..width) { "Simulated character width must fit the display width" }
    }
}
