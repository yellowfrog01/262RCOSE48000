import {
  GitHubMdxTargetConfigSchema,
  type ContentPublicationTarget,
} from "./execution-contracts";
import type { ContentItem } from "./contracts";

const GITHUB_API = "https://api.github.com";

export class ContentPublicationProviderError extends Error {
  readonly code = "content_publication_provider_failed";

  constructor(readonly providerStatus?: number, cause?: unknown) {
    super("content publication provider failed", { cause });
    this.name = "ContentPublicationProviderError";
  }
}

type GitHubRef = { object?: { sha?: string } };
type GitHubContent = { sha?: string };
type GitHubCommitResponse = {
  commit?: { sha?: string; html_url?: string };
};
type GitHubPull = {
  number: number;
  html_url: string;
  state: string;
};
type GitHubRepository = {
  archived?: boolean;
  disabled?: boolean;
  permissions?: { push?: boolean };
};

function encodedRepoPath(value: string): string {
  return value
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function validGitHubPull(value: GitHubPull | null): value is GitHubPull {
  if (
    !value ||
    !Number.isInteger(value.number) ||
    value.number < 1 ||
    typeof value.html_url !== "string" ||
    typeof value.state !== "string"
  ) {
    return false;
  }
  try {
    const url = new URL(value.html_url);
    return url.protocol === "https:" && url.hostname === "github.com";
  } catch {
    return false;
  }
}

class GitHubClient {
  constructor(private readonly token: string) {}

  private async request<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    expected: readonly number[] = [200],
  ): Promise<{ status: number; data: T | null }> {
    let response: Response;
    try {
      response = await fetch(`${GITHUB_API}${path}`, {
        method,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "aao-gn-dashboard",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
        signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      throw new ContentPublicationProviderError(undefined, error);
    }
    if (!expected.includes(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      throw new ContentPublicationProviderError(response.status);
    }
    if (response.status === 204) return { status: response.status, data: null };
    try {
      return {
        status: response.status,
        data: (await response.json()) as T,
      };
    } catch (error) {
      throw new ContentPublicationProviderError(response.status, error);
    }
  }

  async getRef(repo: string, branch: string): Promise<string> {
    const ref = await this.request<GitHubRef>(
      "GET",
      `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
    );
    const sha = ref.data?.object?.sha;
    if (!sha) throw new ContentPublicationProviderError(ref.status);
    return sha;
  }

  async assertWritableRepository(repo: string): Promise<void> {
    const result = await this.request<GitHubRepository>(
      "GET",
      `/repos/${repo}`,
    );
    if (
      !result.data ||
      result.data.archived ||
      result.data.disabled ||
      result.data.permissions?.push !== true
    ) {
      throw new ContentPublicationProviderError(result.status);
    }
  }

  async ensureBranch(
    repo: string,
    baseBranch: string,
    branch: string,
  ): Promise<void> {
    const baseSha = await this.getRef(repo, baseBranch);
    try {
      await this.request(
        "POST",
        `/repos/${repo}/git/refs`,
        { ref: `refs/heads/${branch}`, sha: baseSha },
        [201],
      );
    } catch (error) {
      if (
        !(error instanceof ContentPublicationProviderError) ||
        error.providerStatus !== 422
      ) {
        throw error;
      }
      await this.getRef(repo, branch);
    }
  }

  async getContentSha(
    repo: string,
    branch: string,
    filePath: string,
  ): Promise<string | null> {
    try {
      const result = await this.request<GitHubContent>(
        "GET",
        `/repos/${repo}/contents/${encodedRepoPath(
          filePath,
        )}?ref=${encodeURIComponent(branch)}`,
      );
      return result.data?.sha ?? null;
    } catch (error) {
      if (
        error instanceof ContentPublicationProviderError &&
        error.providerStatus === 404
      ) {
        return null;
      }
      throw error;
    }
  }

  async putContent(args: {
    repo: string;
    branch: string;
    filePath: string;
    content: string;
    message: string;
  }): Promise<string> {
    const existingSha = await this.getContentSha(
      args.repo,
      args.branch,
      args.filePath,
    );
    const result = await this.request<GitHubCommitResponse>(
      "PUT",
      `/repos/${args.repo}/contents/${encodedRepoPath(args.filePath)}`,
      {
        message: args.message,
        content: Buffer.from(args.content, "utf8").toString("base64"),
        branch: args.branch,
        ...(existingSha ? { sha: existingSha } : {}),
      },
      [200, 201],
    );
    const commitSha = result.data?.commit?.sha;
    if (!commitSha) throw new ContentPublicationProviderError(result.status);
    return commitSha;
  }

  async ensurePullRequest(args: {
    repo: string;
    owner: string;
    baseBranch: string;
    branch: string;
    title: string;
    body: string;
  }): Promise<GitHubPull> {
    try {
      const created = await this.request<GitHubPull>(
        "POST",
        `/repos/${args.repo}/pulls`,
        {
          title: args.title,
          head: args.branch,
          base: args.baseBranch,
          body: args.body,
        },
        [201],
      );
      if (!validGitHubPull(created.data)) {
        throw new ContentPublicationProviderError(created.status);
      }
      return created.data;
    } catch (error) {
      if (
        !(error instanceof ContentPublicationProviderError) ||
        error.providerStatus !== 422
      ) {
        throw error;
      }
      const query = new URLSearchParams({
        state: "open",
        head: `${args.owner}:${args.branch}`,
        base: args.baseBranch,
      });
      const existing = await this.request<GitHubPull[]>(
        "GET",
        `/repos/${args.repo}/pulls?${query.toString()}`,
      );
      const pull = existing.data?.[0] ?? null;
      if (!validGitHubPull(pull)) throw error;
      return pull;
    }
  }
}

export interface GitHubPublicationResult {
  status: "awaiting_merge";
  remoteId: string;
  remoteUrl: string;
  commitSha: string;
  proposedPublicUrl: string | null;
}

export async function verifyGitHubPublicationTarget(args: {
  target: ContentPublicationTarget;
  credential: string;
}): Promise<void> {
  if (
    args.target.provider !== "github_mdx" ||
    args.target.publish_mode !== "pull_request"
  ) {
    throw new ContentPublicationProviderError();
  }
  const parsedConfig = GitHubMdxTargetConfigSchema.safeParse(
    args.target.config_json,
  );
  if (!parsedConfig.success) {
    throw new ContentPublicationProviderError();
  }
  const config = parsedConfig.data;
  const client = new GitHubClient(args.credential);
  await client.assertWritableRepository(config.repo);
  await client.getRef(config.repo, config.branch);
}

export async function publishContentAsGitHubPullRequest(args: {
  target: ContentPublicationTarget;
  credential: string;
  item: ContentItem;
  serialized: { slug: string; mdx: string };
}): Promise<GitHubPublicationResult> {
  if (
    args.target.provider !== "github_mdx" ||
    args.target.publish_mode !== "pull_request"
  ) {
    throw new ContentPublicationProviderError();
  }
  const parsedConfig = GitHubMdxTargetConfigSchema.safeParse(
    args.target.config_json,
  );
  if (!parsedConfig.success) {
    throw new ContentPublicationProviderError();
  }
  const config = parsedConfig.data;
  const [owner] = config.repo.split("/");
  const { slug, mdx } = args.serialized;
  const branch = `aao/content-${args.item.id
    .replace(/-/g, "")
    .slice(0, 10)}-v${args.item.version}`;
  const filePath = `${config.content_dir}/${slug}.mdx`;
  const client = new GitHubClient(args.credential);

  await client.ensureBranch(config.repo, config.branch, branch);
  const commitSha = await client.putContent({
    repo: config.repo,
    branch,
    filePath,
    content: mdx,
    message: `content: ${args.item.title}`,
  });
  const pull = await client.ensurePullRequest({
    repo: config.repo,
    owner,
    baseBranch: config.branch,
    branch,
    title: `콘텐츠 발행: ${args.item.title}`,
    body: [
      "운영 대시보드에서 승인된 콘텐츠의 발행 요청입니다.",
      "",
      `- 콘텐츠 ID: \`${args.item.id}\``,
      `- 승인 버전: \`${args.item.version}\``,
      `- 파일: \`${filePath}\``,
      "",
      "병합 후 배포된 페이지를 확인한 다음 대시보드에서 발행 완료 처리해 주세요.",
    ].join("\n"),
  });
  const proposedPublicUrl =
    args.target.public_base_url && config.public_path
      ? `${args.target.public_base_url.replace(/\/$/, "")}${config.public_path.replace(
          "{slug}",
          slug,
        )}`
      : null;

  return {
    status: "awaiting_merge",
    remoteId: String(pull.number),
    remoteUrl: pull.html_url,
    commitSha,
    proposedPublicUrl,
  };
}
