package com.medsource.gamoterp.posprinter

import android.Manifest
import android.app.PendingIntent
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothSocket
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import android.util.Log
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

// ESC/POS receipt printer transports — bytes only (the layout and encoding are in JS, src/printer/). One open
// connection at a time, kept between prints; `connect` with the same target reuses it. Every AsyncFunction runs on
// Expo's background queue (never the JS thread); calls are serialised with `lock` so a print and a status check can't
// interleave on the same socket.
//   * BLUETOOTH — a bonded (paired in Android Settings) classic printer over SPP (RFCOMM, UUID 00001101-…);
//     Android 12+ needs the BLUETOOTH_CONNECT runtime permission (asked from JS before any call here).
//   * USB — host mode: the printer-class interface (else the first one with a bulk-OUT endpoint); bulkTransfer in
//     chunks. Needs the per-device USB permission (requestUsbPermission → the system dialog).
//   * LAN — raw TCP (JetDirect, port 9100 by default) with a connect timeout.

private const val TAG = "PosPrinter"
private val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB")
private const val ACTION_USB_PERMISSION = "com.medsource.gamoterp.posprinter.USB_PERMISSION"
private const val USB_CHUNK = 4096

internal class PrinterBluetoothPermissionException :
  CodedException("Allow \"Nearby devices\" for GamotERP POS (Android Settings → Apps) to use a Bluetooth printer")
internal class PrinterBluetoothOffException :
  CodedException("Bluetooth is off or not available on this tablet")
internal class PrinterNotFoundException(what: String) :
  CodedException("Printer not found: $what")
internal class PrinterUsbPermissionException :
  CodedException("USB permission for the printer was not given — choose the printer again and tap Allow")
internal class PrinterConnectException(message: String, cause: Throwable?) :
  CodedException(message, cause)
internal class PrinterWriteException(message: String, cause: Throwable?) :
  CodedException(message, cause)
internal class PrinterNotConnectedException :
  CodedException("The printer is not connected")
internal class PrinterBadTargetException(message: String) :
  CodedException(message)

private interface PrinterConnection {
  val key: String
  fun isOpen(): Boolean
  @Throws(IOException::class)
  fun write(bytes: ByteArray)
  fun close()
}

private class StreamConnection(
  override val key: String,
  private val closeable: java.io.Closeable,
  private val out: OutputStream,
  private val open: () -> Boolean,
) : PrinterConnection {
  override fun isOpen(): Boolean = try { open() } catch (e: Exception) { false }
  override fun write(bytes: ByteArray) {
    out.write(bytes)
    out.flush()
  }
  override fun close() {
    try { out.close() } catch (_: Exception) {}
    try { closeable.close() } catch (_: Exception) {}
  }
}

private class UsbPrinterConnection(
  override val key: String,
  private val manager: UsbManager,
  private val device: UsbDevice,
  private val connection: UsbDeviceConnection,
  private val intf: UsbInterface,
  private val endpoint: UsbEndpoint,
  private val timeoutMs: Int,
) : PrinterConnection {
  @Volatile private var closed = false

  // Unplugged → gone from deviceList.
  override fun isOpen(): Boolean = !closed && manager.deviceList.values.any { it.deviceName == device.deviceName }

  override fun write(bytes: ByteArray) {
    var offset = 0
    while (offset < bytes.size) {
      val len = minOf(USB_CHUNK, bytes.size - offset)
      val sent = connection.bulkTransfer(endpoint, bytes, offset, len, timeoutMs)
      if (sent <= 0) throw IOException("USB transfer failed ($sent)")
      offset += sent
    }
  }

  override fun close() {
    closed = true
    try { connection.releaseInterface(intf) } catch (_: Exception) {}
    try { connection.close() } catch (_: Exception) {}
  }
}

class PosPrinterModule : Module() {
  private val lock = Any()
  private var current: PrinterConnection? = null

  private val context: Context
    get() = appContext.reactContext?.applicationContext ?: throw IllegalStateException("No React context")

  override fun definition() = ModuleDefinition {
    Name("PosPrinter")

    OnDestroy {
      synchronized(lock) { closeCurrent() }
    }

    // ---- Bluetooth ----------------------------------------------------------------------------------------------

    // { supported, enabled } — enabled = the adapter is on (false also when there is no adapter).
    AsyncFunction("bluetoothState") {
      val adapter = bluetoothAdapter()
      return@AsyncFunction mapOf(
        "supported" to (adapter != null),
        "enabled" to (try { adapter?.isEnabled == true } catch (e: SecurityException) { false }),
      )
    }

    // Bonded (paired) devices: [{ name, address, isPrinter }]. isPrinter = the Bluetooth class says imaging/printer
    // (many cheap printers report "uncategorized", so JS lists every device and only sorts printers first).
    AsyncFunction("listBluetoothDevices") {
      requireBluetoothPermission()
      val adapter = bluetoothAdapter() ?: throw PrinterBluetoothOffException()
      try {
        if (!adapter.isEnabled) throw PrinterBluetoothOffException()
        return@AsyncFunction adapter.bondedDevices.orEmpty().map { d ->
          val major = d.bluetoothClass?.majorDeviceClass
          mapOf(
            "name" to (d.name ?: d.address),
            "address" to d.address,
            "isPrinter" to (major == android.bluetooth.BluetoothClass.Device.Major.IMAGING),
          )
        }
      } catch (e: SecurityException) {
        throw PrinterBluetoothPermissionException()
      }
    }

    // ---- USB ----------------------------------------------------------------------------------------------------

    // Attached USB devices that have a bulk-OUT endpoint: [{ deviceName, name, vendorId, productId, isPrinter,
    // hasPermission }]. deviceName (/dev/bus/usb/…) is the id JS stores; it can change after a re-plug, so JS also
    // keeps vendorId/productId and re-finds the device by them.
    AsyncFunction("listUsbDevices") {
      val manager = usbManager()
      return@AsyncFunction manager.deviceList.values.mapNotNull { d ->
        val pick = pickUsbInterface(d) ?: return@mapNotNull null
        val name = try { d.productName } catch (e: SecurityException) { null }
        val maker = try { d.manufacturerName } catch (e: SecurityException) { null }
        mapOf(
          "deviceName" to d.deviceName,
          "name" to listOfNotNull(maker, name).joinToString(" ").ifBlank { "USB device %04x:%04x".format(d.vendorId, d.productId) },
          "vendorId" to d.vendorId,
          "productId" to d.productId,
          "isPrinter" to (pick.first.interfaceClass == UsbConstants.USB_CLASS_PRINTER),
          "hasPermission" to manager.hasPermission(d),
        )
      }
    }

    // Shows the system "Allow GamotERP POS to access <device>?" dialog when needed; resolves true when allowed.
    AsyncFunction("requestUsbPermission") { deviceName: String, promise: Promise ->
      val ctx = context
      val manager = usbManager()
      val device = manager.deviceList[deviceName]
      if (device == null) {
        promise.reject(PrinterNotFoundException(deviceName))
        return@AsyncFunction
      }
      if (manager.hasPermission(device)) {
        promise.resolve(true)
        return@AsyncFunction
      }
      val done = AtomicBoolean(false)
      val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
          if (intent.action != ACTION_USB_PERMISSION) return
          if (!done.compareAndSet(false, true)) return
          try { ctx.unregisterReceiver(this) } catch (_: Exception) {}
          val granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false) || manager.hasPermission(device)
          promise.resolve(granted)
        }
      }
      val filter = IntentFilter(ACTION_USB_PERMISSION)
      if (Build.VERSION.SDK_INT >= 33) {
        ctx.registerReceiver(receiver, filter, Context.RECEIVER_NOT_EXPORTED)
      } else {
        @Suppress("UnspecifiedRegisterReceiverFlag")
        ctx.registerReceiver(receiver, filter)
      }
      // Explicit (package-scoped) intent + FLAG_MUTABLE: UsbManager adds EXTRA_PERMISSION_GRANTED to it (Android 12+
      // needs mutable for that; Android 14 refuses a mutable implicit intent).
      val intent = Intent(ACTION_USB_PERMISSION).setPackage(ctx.packageName)
      val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0)
      val pending = PendingIntent.getBroadcast(ctx, 0, intent, flags)
      try {
        manager.requestPermission(device, pending)
      } catch (e: Exception) {
        if (done.compareAndSet(false, true)) {
          try { ctx.unregisterReceiver(receiver) } catch (_: Exception) {}
          promise.reject(PrinterConnectException("Could not ask for USB permission: ${e.message}", e))
        }
      }
      Unit
    }

    // ---- Connection ---------------------------------------------------------------------------------------------

    // kind: "BLUETOOTH" (target = MAC address) | "USB" (target = deviceName) | "LAN" (target = host, port).
    // Reuses the open connection when it is to the same target and still open; otherwise closes it and opens anew.
    AsyncFunction("connect") { kind: String, target: String, port: Int, timeoutMs: Int ->
      synchronized(lock) {
        val key = "$kind|$target|$port"
        val open = current
        if (open != null && open.key == key && open.isOpen()) return@AsyncFunction Unit
        closeCurrent()
        current = when (kind) {
          "BLUETOOTH" -> openBluetooth(key, target)
          "USB" -> openUsb(key, target, timeoutMs)
          "LAN" -> openTcp(key, target, port, timeoutMs)
          else -> throw PrinterBadTargetException("Unknown printer connection: $kind")
        }
      }
      Unit
    }

    AsyncFunction("isConnected") {
      val open: Boolean = synchronized(lock) { current?.isOpen() == true }
      open
    }

    // Writes raw bytes on the open connection. A failure closes it (the next connect opens a fresh one).
    AsyncFunction("write") { data: ByteArray ->
      synchronized(lock) {
        val conn = current ?: throw PrinterNotConnectedException()
        try {
          conn.write(data)
        } catch (e: Exception) {
          Log.w(TAG, "Printer write failed", e)
          closeCurrent()
          throw PrinterWriteException("Printing failed: ${e.message ?: "the printer stopped answering"}", e)
        }
      }
      Unit
    }

    AsyncFunction("disconnect") {
      synchronized(lock) { closeCurrent() }
      Unit
    }
  }

  // ---- helpers (called under `lock`) --------------------------------------------------------------------------------

  private fun closeCurrent() {
    current?.close()
    current = null
  }

  private fun bluetoothAdapter(): BluetoothAdapter? =
    (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter

  private fun requireBluetoothPermission() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
      context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED
    ) {
      throw PrinterBluetoothPermissionException()
    }
  }

  private fun usbManager(): UsbManager =
    context.getSystemService(Context.USB_SERVICE) as? UsbManager
      ?: throw PrinterConnectException("USB host is not available on this tablet", null)

  private fun openBluetooth(key: String, address: String): PrinterConnection {
    requireBluetoothPermission()
    val adapter = bluetoothAdapter() ?: throw PrinterBluetoothOffException()
    try {
      if (!adapter.isEnabled) throw PrinterBluetoothOffException()
      if (!BluetoothAdapter.checkBluetoothAddress(address)) throw PrinterBadTargetException("Not a Bluetooth address: $address")
      val device = adapter.getRemoteDevice(address)
      // Discovery slows RFCOMM connects; cancelling it needs BLUETOOTH_SCAN on Android 12+, which we don't ask for.
      try { adapter.cancelDiscovery() } catch (_: SecurityException) {}
      var socket: BluetoothSocket = device.createRfcommSocketToServiceRecord(SPP_UUID)
      try {
        socket.connect()
      } catch (first: IOException) {
        // Some printers only accept an insecure (no-MITM) RFCOMM link.
        try { socket.close() } catch (_: Exception) {}
        socket = device.createInsecureRfcommSocketToServiceRecord(SPP_UUID)
        try {
          socket.connect()
        } catch (second: IOException) {
          try { socket.close() } catch (_: Exception) {}
          throw PrinterConnectException("Could not connect to the Bluetooth printer — is it on and in range?", second)
        }
      }
      val s = socket
      return StreamConnection(key, s, s.outputStream) { s.isConnected }
    } catch (e: SecurityException) {
      throw PrinterBluetoothPermissionException()
    }
  }

  /** The printer-class interface with a bulk-OUT endpoint, else the first interface that has one. */
  private fun pickUsbInterface(device: UsbDevice): Pair<UsbInterface, UsbEndpoint>? {
    var fallback: Pair<UsbInterface, UsbEndpoint>? = null
    for (i in 0 until device.interfaceCount) {
      val intf = device.getInterface(i)
      var out: UsbEndpoint? = null
      for (e in 0 until intf.endpointCount) {
        val ep = intf.getEndpoint(e)
        if (ep.type == UsbConstants.USB_ENDPOINT_XFER_BULK && ep.direction == UsbConstants.USB_DIR_OUT) {
          out = ep
          break
        }
      }
      if (out == null) continue
      if (intf.interfaceClass == UsbConstants.USB_CLASS_PRINTER) return intf to out
      if (fallback == null) fallback = intf to out
    }
    return fallback
  }

  private fun openUsb(key: String, deviceName: String, timeoutMs: Int): PrinterConnection {
    val manager = usbManager()
    val device = manager.deviceList[deviceName] ?: throw PrinterNotFoundException("USB printer is not plugged in")
    if (!manager.hasPermission(device)) throw PrinterUsbPermissionException()
    val (intf, endpoint) = pickUsbInterface(device)
      ?: throw PrinterBadTargetException("This USB device has no printer output")
    val connection = manager.openDevice(device)
      ?: throw PrinterConnectException("Could not open the USB printer", null)
    if (!connection.claimInterface(intf, true)) {
      connection.close()
      throw PrinterConnectException("The USB printer is busy (another app is using it)", null)
    }
    return UsbPrinterConnection(key, manager, device, connection, intf, endpoint, timeoutMs.coerceAtLeast(1000))
  }

  private fun openTcp(key: String, host: String, port: Int, timeoutMs: Int): PrinterConnection {
    if (host.isBlank() || port !in 1..65535) throw PrinterBadTargetException("Enter the printer's IP address and port")
    val socket = Socket()
    try {
      socket.connect(InetSocketAddress(host, port), timeoutMs.coerceAtLeast(1000))
      socket.tcpNoDelay = true
      socket.keepAlive = true
      socket.soTimeout = timeoutMs.coerceAtLeast(1000)
    } catch (e: Exception) {
      try { socket.close() } catch (_: Exception) {}
      throw PrinterConnectException("Could not reach the printer at $host:$port — check the address and the Wi-Fi", e)
    }
    return StreamConnection(key, socket, socket.getOutputStream()) {
      socket.isConnected && !socket.isClosed && !socket.isOutputShutdown
    }
  }
}
