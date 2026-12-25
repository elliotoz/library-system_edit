import Link from 'next/link';

export default function SubmitMaterialPage() {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-6 dark:bg-gray-800 dark:border-gray-700">
      <h1 className="text-2xl font-semibold">Submit research to the library</h1>
      <p className="mt-3 text-gray-600 dark:text-gray-300">Contact the library administrator with your publication and permission to share it. Only librarians can upload or edit academic materials.</p>
      <Link href="/dashboard/instructor" className="mt-4 inline-block text-primary-600">Back to dashboard</Link>
    </section>
  );
}
