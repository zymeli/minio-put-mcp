import * as Minio from 'minio';
import { MinIOConfig, PutResult } from './types.js';
import * as fs from 'node:fs';
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';

/**
 * MinIO 纯 PUT 客户端
 *
 * 职责单一：连接 MinIO 服务器，只提供 put 相关操作。
 * - 文件上传（单文件 / 批量）
 * - 流式上传（从 URL 源直传 MinIO）
 * - JSON 元数据上传（内存字串直传）
 */
export class MinIOPutClient {
  private client: Minio.Client | null = null;
  private config: MinIOConfig | null = null;

  /** 连接到 MinIO 服务器（PUT-only 账号无需 list 权限，连通性在首次上传时验证） */
  async connect(config: MinIOConfig): Promise<void> {
    this.client = new Minio.Client({
      endPoint: config.endPoint,
      port: config.port,
      useSSL: config.useSSL,
      accessKey: config.accessKey,
      secretKey: config.secretKey,
      region: config.region,
    });
    this.config = config;
  }

  /** 确保已连接，未连接时抛出异常 */
  private ensureConnected(): void {
    if (!this.client || !this.config) {
      throw new Error('未连接到 MinIO 服务器，请先调用 connect');
    }
  }

  /** 将元数据值中的非 ASCII 字符进行 URL 编码，避免 HTTP header 报错 */
  private encodeMetadata(metadata?: Record<string, string>): Record<string, string> | undefined {
    if (!metadata) return undefined;
    const encoded: Record<string, string> = {};
    for (const [key, value] of Object.entries(metadata)) {
      // 仅对含非 ASCII 字符的值做编码，纯 ASCII 值原样保留
      encoded[key] = /^[\x00-\x7F]*$/.test(value) ? value : encodeURIComponent(value);
    }
    return encoded;
  }

  // ========================================================
  //  文件上传
  // ========================================================

  /**
   * 上传单个本地文件
   * 使用 minio 的 fPutObject，直接从文件路径上传，效率更高
   */
  async putFile(
    bucketName: string,
    objectName: string,
    filePath: string,
    metadata?: Record<string, string>
  ): Promise<PutResult> {
    this.ensureConnected();

    if (!fs.existsSync(filePath)) {
      throw new Error(`文件不存在: ${filePath}`);
    }

    const info = await this.client!.fPutObject(
      bucketName,
      objectName,
      filePath,
      this.encodeMetadata(metadata)
    );

    return {
      etag: info.etag,
      versionId: info.versionId ?? undefined,
    };
  }

  // ========================================================
  //  流式上传（从 URL 源）
  // ========================================================

  /**
   * 从 URL 源流式上传到 MinIO
   * 数据不落盘、不占用内存，适用于大文件（音频/视频等）
   */
  async putStreamFromUrl(
    bucketName: string,
    objectName: string,
    sourceUrl: string,
    contentType?: string,
    metadata?: Record<string, string>
  ): Promise<PutResult> {
    this.ensureConnected();

    const response = await fetch(sourceUrl);
    if (!response.ok) {
      throw new Error(
        `获取 URL 失败: ${sourceUrl} (HTTP ${response.status} ${response.statusText})`
      );
    }

    // 自动推导 contentType
    const effectiveMeta: Record<string, string> = { ...this.encodeMetadata(metadata) };
    const effectiveContentType =
      contentType || response.headers.get('content-type') || 'application/octet-stream';
    effectiveMeta['Content-Type'] = effectiveContentType;

    // Web ReadableStream → Node.js Readable
    const nodeStream = Readable.fromWeb(response.body! as unknown as WebReadableStream);

    const info = await this.client!.putObject(
      bucketName,
      objectName,
      nodeStream,
      undefined, // size unknown
      effectiveMeta
    );

    return {
      etag: info.etag,
      versionId: info.versionId ?? undefined,
    };
  }

  // ========================================================
  //  JSON 元数据上传（内存直传）
  // ========================================================

  /**
   * 上传 JSON 元数据对象
   * JSON 直接在内存中序列化为字符串，无需本地文件
   */
  async putJsonMetadata(
    bucketName: string,
    objectName: string,
    jsonData: object
  ): Promise<PutResult> {
    this.ensureConnected();

    const jsonString = JSON.stringify(jsonData, null, 2);
    const info = await this.client!.putObject(
      bucketName,
      objectName,
      jsonString,
      Buffer.byteLength(jsonString, 'utf-8'),
      { 'Content-Type': 'application/json' }
    );

    return {
      etag: info.etag,
      versionId: info.versionId ?? undefined,
    };
  }
}
