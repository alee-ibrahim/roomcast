//! Windows Graphics Capture of one monitor into GPU textures (no CPU copies, cursor and border off).

use super::gpu::Gpu;
use anyhow::{Context, Result};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Direct3D11::ID3D11Texture2D;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Gdi::HMONITOR;
use windows::Win32::System::WinRT::Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::core::{IInspectable, Interface, factory};

pub struct Capture {
    session: GraphicsCaptureSession,
    pool: Direct3D11CaptureFramePool,
    _item: GraphicsCaptureItem,
    pub width: u32,
    pub height: u32,
    /// Set when Windows closes the capture item (display removed, window closed, capture revoked).
    pub closed: Arc<AtomicBool>,
}

impl Capture {
    /// Starts capturing `monitor`; `on_frame` runs on a capture thread for every new frame.
    pub fn start<F>(gpu: &Gpu, monitor: HMONITOR, fps: u32, on_frame: F) -> Result<Self>
    where
        F: Fn(&ID3D11Texture2D) + Send + Sync + 'static,
    {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem =
            unsafe { interop.CreateForMonitor(monitor) }.context("capture item for the display")?;
        Self::start_item(gpu, item, fps, on_frame)
    }

    /// Starts capturing one window (follows it when it moves; a resize restarts the stream).
    pub fn start_window<F>(gpu: &Gpu, hwnd: HWND, fps: u32, on_frame: F) -> Result<Self>
    where
        F: Fn(&ID3D11Texture2D) + Send + Sync + 'static,
    {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem =
            unsafe { interop.CreateForWindow(hwnd) }.context("capture item for the window")?;
        Self::start_item(gpu, item, fps, on_frame)
    }

    fn start_item<F>(gpu: &Gpu, item: GraphicsCaptureItem, fps: u32, on_frame: F) -> Result<Self>
    where
        F: Fn(&ID3D11Texture2D) + Send + Sync + 'static,
    {
        let size = item.Size()?;

        let dxgi: IDXGIDevice = gpu.device.cast()?;
        let inspectable: IInspectable = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }?;
        let d3d: IDirect3DDevice = inspectable.cast()?;

        let pool =
            Direct3D11CaptureFramePool::CreateFreeThreaded(&d3d, DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, size)?;
        let session = pool.CreateCaptureSession(&item)?;
        let _ = session.SetIsCursorCaptureEnabled(false);
        let _ = session.SetIsBorderRequired(false);
        // Do not wake us more often than the frame rate we encode at (Windows 11 24H2+; ignored before).
        let _ = session
            .SetMinUpdateInterval(windows::Foundation::TimeSpan { duration: 10_000_000 / i64::from(fps.max(1)) });

        pool.FrameArrived(&TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |pool, _| {
            let Some(pool) = pool.as_ref() else { return Ok(()) };
            let frame = pool.TryGetNextFrame()?;
            let surface = frame.Surface()?;
            let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
            let texture: ID3D11Texture2D = unsafe { access.GetInterface()? };
            on_frame(&texture);
            frame.Close()?;
            Ok(())
        }))?;
        let closed = Arc::new(AtomicBool::new(false));
        let flag = closed.clone();
        item.Closed(&TypedEventHandler::<GraphicsCaptureItem, IInspectable>::new(move |_, _| {
            flag.store(true, Ordering::Relaxed);
            Ok(())
        }))?;
        session.StartCapture()?;
        Ok(Self { session, pool, _item: item, width: size.Width as u32, height: size.Height as u32, closed })
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}
