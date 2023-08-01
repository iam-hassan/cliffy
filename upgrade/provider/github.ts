import {
  type BinaryAsset,
  type BinaryUpgradeContext,
  type Extract,
  Provider,
  type ProviderOptions,
  type Versions,
} from "../provider.ts";
import { AssetNotFoundError } from "../asset-not-found-error.ts";
import {
  type AssetResolver,
  type BinaryNameResolver,
  resolveAssetName,
  resolveBinaryName,
} from "../asset.ts";
import { resolveToken, type TokenResolver } from "../token.ts";
import { hasPermission } from "@cliffy/internal/runtime/has-permission";
import { bold, brightBlue } from "@std/fmt/colors";

/** Resolves the token used to authenticate github api requests. */
export type GithubTokenResolver = TokenResolver;

/**
 * Resolves the release asset filename for a build target, either as a
 * `os-arch` -> filename map or a function.
 */
export type GithubAssetResolver = AssetResolver;

export interface GithubProviderOptions extends ProviderOptions {
  repository: string;
  branches?: boolean;
  /**
   * Github token, or a resolver returning one. Falls back to the `GITHUB_TOKEN`
   * and `GH_TOKEN` environment variables.
   */
  token?: string | GithubTokenResolver;
  /**
   * Release asset to download per build target. Enables binary upgrades for
   * clis compiled with `deno compile` and friends.
   */
  asset?: GithubAssetResolver;
  /** Binary to extract from an archive asset. Defaults to the cli name. */
  binaryName?: BinaryNameResolver;
  /** Custom extractor(s) for archive formats that aren't handled built-in. */
  extract?: Extract;
  /** Default install location for the downloaded binary. */
  location?: string;
}

export interface GithubVersions extends Versions {
  tags: Array<string>;
  branches: Array<string>;
}

export class GithubProvider extends Provider {
  name = "github";
  private readonly repositoryUrl = "https://github.com/";
  private readonly registryUrl = "https://raw.githubusercontent.com/";
  private readonly apiUrl = "https://api.github.com/repos/";
  private readonly repositoryName: string;
  private readonly listBranches?: boolean;
  private readonly githubToken?: string | GithubTokenResolver;
  private readonly asset?: GithubAssetResolver;
  private readonly binaryName?: BinaryNameResolver;
  private readonly extract?: Extract;
  private readonly binaryLocation?: string;

  constructor(
    {
      repository,
      branches = true,
      token,
      asset,
      binaryName,
      extract,
      location,
      main,
      logger,
    }: GithubProviderOptions,
  ) {
    super({ main, logger });
    this.repositoryName = repository;
    this.listBranches = branches;
    this.githubToken = token;
    this.asset = asset;
    this.binaryName = binaryName;
    this.extract = extract;
    this.binaryLocation = location;
  }

  override get supportsBinaryUpgrade(): boolean {
    return !!this.asset;
  }

  override get location(): string | undefined {
    return this.binaryLocation;
  }

  hasRequiredPermissions(): Promise<boolean> {
    return hasPermission({ name: "net", host: new URL(this.apiUrl).host });
  }

  async getVersions(
    _name: string,
  ): Promise<GithubVersions> {
    const { tags, branches } = await this.getRefs();
    const branchNames = branches.map((branch) => branch.name);

    return {
      versions: [
        ...tags,
        ...branchNames,
      ],
      latest: tags[0],
      tags,
      branches: branchNames,
    };
  }

  getRepositoryUrl(_name: string, version?: string): string {
    return new URL(
      `${this.repositoryName}${version ? `/releases/tag/${version}` : ""}`,
      this.repositoryUrl,
    ).href;
  }

  getRegistryUrl(_name: string, version: string): string {
    return new URL(`${this.repositoryName}/${version}`, this.registryUrl).href;
  }

  override async listVersions(
    _name: string,
    currentVersion?: string,
  ): Promise<void> {
    const { tags, branches } = await this.getRefs();
    const showBranches = !!this.listBranches && branches.length > 0;
    const indent = showBranches ? 2 : 0;
    if (showBranches) {
      console.log("\n" + " ".repeat(indent) + bold(brightBlue("Tags:\n")));
    }
    super.printVersions(tags, currentVersion, { indent });
    if (showBranches) {
      const branchNames = branches.map((branch) =>
        branch.protected ? `${branch.name} (${bold("Protected")})` : branch.name
      );
      console.log("\n" + " ".repeat(indent) + bold(brightBlue("Branches:\n")));
      super.printVersions(branchNames, currentVersion, { maxCols: 5, indent });
      console.log();
    }
  }

  override async getBinaryAsset(
    context: BinaryUpgradeContext,
  ): Promise<BinaryAsset> {
    const assetName = resolveAssetName(this.asset, context);
    const release = await this.gitFetch<GithubRelease>(
      `releases/tags/${context.version}`,
    );
    const releaseAsset = release.assets
      ?.find((asset) => asset.name === assetName);

    if (!releaseAsset) {
      throw new AssetNotFoundError(
        `No asset "${assetName}" found in release "${context.version}" of ${this.repositoryName}.` +
          (release.assets?.length
            ? ` Available assets: ${
              release.assets.map((asset) => asset.name).join(", ")
            }`
            : " The release has no assets."),
      );
    }

    const token = await this.getToken();
    const headers: Record<string, string> = {
      Accept: "application/octet-stream",
    };
    if (token) {
      headers.Authorization = `token ${token}`;
    }

    return {
      url: releaseAsset.url,
      name: assetName,
      headers,
      binaryName: resolveBinaryName(this.binaryName, context),
      extract: this.extract,
    };
  }

  private getToken(): Promise<string | undefined> {
    return resolveToken(this.githubToken, ["GITHUB_TOKEN", "GH_TOKEN"]);
  }

  private async getRefs(): Promise<{
    tags: Array<string>;
    branches: Array<GithubBranch>;
  }> {
    const [tags, branches] = await Promise.all([
      this.gitFetch<Array<{ ref: string }>>("git/refs/tags"),
      this.gitFetch<Array<GithubBranch>>("branches"),
    ]);

    return {
      tags: tags
        .map((tag) => tag.ref.replace(/^refs\/tags\//, ""))
        .reverse(),
      branches: branches
        .sort((a, b) =>
          (a.protected === b.protected) ? 0 : (a.protected ? 1 : -1)
        )
        .reverse(),
    };
  }

  private getApiUrl(endpoint: string): string {
    return new URL(`${this.repositoryName}/${endpoint}`, this.apiUrl).href;
  }

  private async gitFetch<T>(endpoint: string): Promise<T> {
    const headers = new Headers({ "Content-Type": "application/json" });
    const token = await this.getToken();
    if (token) {
      headers.set("Authorization", `token ${token}`);
    }
    const response = await fetch(
      this.getApiUrl(endpoint),
      {
        method: "GET",
        cache: "default",
        headers,
      },
    );

    if (!response.status) {
      throw new Error(
        "couldn't fetch versions - try again after sometime",
      );
    }

    const data: GithubResponse & T = await response.json();

    if (
      typeof data === "object" && "message" in data &&
      "documentation_url" in data
    ) {
      throw new Error(data.message + " " + data.documentation_url);
    }

    return data;
  }
}

interface GithubResponse {
  message: string;
  // deno-lint-ignore camelcase
  documentation_url: string;
}

interface GithubRelease {
  assets: Array<{
    name: string;
    url: string;
  }>;
}

interface GithubBranch {
  name: string;
  protected: boolean;
}
