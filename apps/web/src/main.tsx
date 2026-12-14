import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Toaster } from "sonner";
import "./index.css";
import { LoginPage } from "./pages/admin/Login";
import { MachineDetailPage } from "./pages/admin/MachineDetail";
import { MachinesPage } from "./pages/admin/Machines";
import { RoomDetailPage } from "./pages/admin/RoomDetail";
import { RoomsPage } from "./pages/admin/Rooms";
import { OverviewPage } from "./pages/admin/Overview";
import { ViewersPage } from "./pages/admin/Viewers";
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
          <Route path="/s/:code" element={<ViewerPage />} />
          <Route path="/s/:code/:pair" element={<ViewerPage />} />
          <Route path="/display/:code" element={<DisplayPage />} />
          <Route path="/admin/login" element={<LoginPage />} />
          <Route path="/admin" element={<OverviewPage />} />
          <Route path="/admin/rooms" element={<RoomsPage />} />
          <Route path="/admin/rooms/:id" element={<RoomDetailPage />} />
          <Route path="/admin/machines" element={<MachinesPage />} />
          <Route path="/admin/machines/:id" element={<MachineDetailPage />} />
          <Route path="/admin/viewers" element={<ViewersPage />} />
          <Route path="*" element={<HomePage />} />
        </Routes>
      </BrowserRouter>
      <Toaster position="top-center" richColors closeButton />
    </QueryClientProvider>
  </StrictMode>,
);
