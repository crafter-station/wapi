import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/page";
import { notFound } from "next/navigation";
import { Operations } from "@/components/operations";
import { getMDXComponents } from "@/mdx-components";
import { source } from "@/lib/source";

/**
 * Every docs page.
 *
 * Rendered per request rather than prerendered: the API reference links in the shell and in each
 * page's "operations covered" list come from `API_PUBLIC_URL` in the container environment, which
 * is not known when the image is built. The search index is built from the same page tree by its
 * own route, so it is unaffected by this.
 */
export const dynamic = "force-dynamic";

export default async function Page(props: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await props.params;
  const page = source.getPage(slug);
  if (!page) notFound();

  const MDX = page.data.body;

  return (
    <DocsPage toc={page.data.toc} full={page.data.full}>
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription>{page.data.description}</DocsDescription>
      <DocsBody>
        <MDX components={getMDXComponents()} />
        {/*
          Rendered here rather than written into each page, so every page that declares coverage
          shows it, in the same place, without any MDX boilerplate to forget.
        */}
        <Operations ids={page.data.operations ?? []} />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateMetadata(props: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await props.params;
  const page = source.getPage(slug);
  if (!page) notFound();
  return { description: page.data.description, title: page.data.title };
}
