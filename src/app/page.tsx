import { MonitorDashboard } from "@/components/MonitorDashboard";

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-3xl flex-col justify-center px-4 py-8 sm:px-6 sm:py-12">
      <MonitorDashboard />
    </main>
  );
}
