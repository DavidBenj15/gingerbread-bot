import { MonitorDashboard } from "@/components/MonitorDashboard";
import { Snowfall } from "@/components/Snowfall";

export default function HomePage() {
  return (
    <>
      <div aria-hidden="true" className="winter-sky" />
      <Snowfall />
      <main className="relative z-10 mx-auto flex min-h-dvh w-full max-w-[720px] flex-col justify-start px-4 pt-[8dvh] pb-[calc(5rem+env(safe-area-inset-bottom))] sm:px-6 sm:pt-[13dvh]">
        <MonitorDashboard />
      </main>
    </>
  );
}
