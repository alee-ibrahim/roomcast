import { useQuery } from "@tanstack/react-query";
import {
  ChevronsUpDownIcon,
  DoorOpenIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  MonitorUpIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { Link, NavLink, Navigate, useLocation } from "react-router";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { api, type Me } from "@/lib/api";

interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}

const NAV: NavItem[] = [
  { to: "/admin", label: "Overview", icon: LayoutDashboardIcon },
  { to: "/admin/rooms", label: "Rooms", icon: DoorOpenIcon },
  { to: "/admin/machines", label: "Machines", icon: MonitorUpIcon },
  { to: "/admin/viewers", label: "Viewers", icon: UsersIcon },
];

const isActive = (to: string, pathname: string) =>
  to === "/admin" ? pathname === "/admin" : pathname === to || pathname.startsWith(`${to}/`);

function initials(name: string) {
  return (
    name
      .split(/[\s@.]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]!.toUpperCase())
      .join("") || "A"
  );
}

function UserMenu({ me }: { me: Me }) {
  const signOut = async () => {
    await api("/api/auth/logout", { method: "POST" });
    location.assign("/admin/login?signed_out=1");
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<SidebarMenuButton size="lg" className="data-popup-open:bg-sidebar-accent" />}>
        <Avatar className="size-8 rounded-lg">
          <AvatarFallback className="rounded-lg">{initials(me.name)}</AvatarFallback>
        </Avatar>
        <div className="grid flex-1 text-left text-sm leading-tight">
          <span className="truncate font-medium">{me.name}</span>
          <span className="truncate text-xs text-muted-foreground">{me.email}</span>
        </div>
        <ChevronsUpDownIcon className="ml-auto size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="end" className="min-w-56">
        <DropdownMenuLabel className="truncate">{me.email}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={signOut}>
          <LogOutIcon />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AppSidebar({ me }: { me: Me }) {
  const { pathname } = useLocation();
  const { setOpenMobile } = useSidebar();
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" tooltip="roomcast" render={<NavLink to="/admin" onClick={() => setOpenMobile(false)} />}>
              <img src="/icon.svg" alt="" className="size-8 shrink-0" />
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-semibold">roomcast</span>
                <span className="truncate text-xs text-muted-foreground">Screen share to phones</span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Manage</SidebarGroupLabel>
          <SidebarMenu>
            {NAV.map((n) => (
              <SidebarMenuItem key={n.to}>
                <SidebarMenuButton
                  isActive={isActive(n.to, pathname)}
                  tooltip={n.label}
                  className="max-md:h-10"
                  render={<NavLink to={n.to} end={n.to === "/admin"} onClick={() => setOpenMobile(false)} />}
                >
                  <n.icon />
                  <span>{n.label}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <UserMenu me={me} />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}

function Crumbs({ extra }: { extra?: string }) {
  const { pathname } = useLocation();
  const section = [...NAV].reverse().find((n) => isActive(n.to, pathname)) ?? NAV[0]!;
  const trail = [{ label: section.label, to: section.to }, ...(extra ? [{ label: extra, to: "" }] : [])];
  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="hidden md:inline-flex">
          <BreadcrumbLink render={<Link to="/admin" />}>roomcast</BreadcrumbLink>
        </BreadcrumbItem>
        {trail.map((c, i) => (
          <Fragment key={i}>
            <BreadcrumbSeparator className={i === 0 ? "hidden md:block" : undefined} />
            <BreadcrumbItem className="min-w-0">
              {i === trail.length - 1 ? (
                <BreadcrumbPage className="truncate">{c.label}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink render={<Link to={c.to} />}>{c.label}</BreadcrumbLink>
              )}
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

/** Sidebar shell for every admin page; redirects to the login page without a session. */
export function AdminShell({ children, crumb }: { children: ReactNode; crumb?: string }) {
  const { pathname } = useLocation();
  const me = useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/api/auth/me"), retry: false, staleTime: 60_000 });
  if (me.isError) return <Navigate to={`/admin/login?next=${encodeURIComponent(pathname)}`} replace />;
  return (
    <TooltipProvider>
      <SidebarProvider>
        {me.data ? <AppSidebar me={me.data} /> : null}
        <SidebarInset className="min-w-0">
          <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b bg-background/95 pt-[env(safe-area-inset-top)] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] backdrop-blur supports-[backdrop-filter]:bg-background/80">
            <SidebarTrigger className="-ml-1" aria-label="Toggle menu" />
            <Separator orientation="vertical" className="mr-2 data-[orientation=vertical]:h-4" />
            <Crumbs extra={crumb} />
          </header>
          <main className="mx-auto flex w-full max-w-[1280px] min-w-0 flex-1 flex-col gap-4 px-3 py-4 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(1.5rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))] md:gap-6 md:px-6 md:py-6 lg:px-8">
            {me.data ? children : <Skeleton className="h-40 w-full" />}
          </main>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}
