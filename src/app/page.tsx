import { MonitorDashboard } from "@/components/MonitorDashboard";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-lg flex-col justify-start px-4 pt-[12dvh] pb-[calc(11.5rem+env(safe-area-inset-bottom))] sm:px-6 sm:pt-[14dvh]">
      <MonitorDashboard />
    </main>
  );
}
