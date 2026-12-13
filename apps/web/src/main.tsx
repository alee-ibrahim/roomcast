import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Toaster } from "sonner";
import "./index.css";
import { DevicesPage } from "./pages/admin/Devices";
import { LoginPage } from "./pages/admin/Login";
import { OverviewPage } from "./pages/admin/Overview";
import { RoomDetailPage } from "./pages/admin/RoomDetail";
import { RoomsPage } from "./pages/admin/Rooms";
import { SessionsPage } from "./pages/admin/Sessions";
import { DisplayPage } from "./pages/Display";
import { HomePage } from "./pages/Home";
import { ViewerPage } from "./pages/Viewer";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/r/:slug" element={<ViewerPage />} />
          <Route path="/display/:slug" element={<DisplayPage />} />
          <Route path="/admin/login" element={<LoginPage />} />
          <Route path="/admin" element={<OverviewPage />} />
          <Route path="/admin/rooms" element={<RoomsPage />} />
          <Route path="/admin/rooms/:id" element={<RoomDetailPage />} />
          <Route path="/admin/devices" element={<DevicesPage />} />
          <Route path="/admin/sessions" element={<SessionsPage />} />
          <Route path="*" element={<HomePage />} />
        </Routes>
      </BrowserRouter>
      <Toaster position="top-center" richColors closeButton />
    </QueryClientProvider>
  </StrictMode>,
);
