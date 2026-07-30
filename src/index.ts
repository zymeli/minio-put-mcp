#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';
import { randomUUID, createHash } from 'node:crypto';
import * as os from 'node:os';
import { z } from 'zod';
import { MinIOPutClient } from './minio-client.js';
import {
  MinIOConfigSchema,
  DID_REGEX,
  SID_REGEX,
  PutFileInputSchema,
  PutFilesInputSchema,
  PutStreamInputSchema,
  PutMetadata,
  ToolResponseContent,
} from './types.js';

/** 元数据 JSON 的 schema 来源，AI Agent 可借此理解字段含义 */
const TOOL_SCHEMA = 'https://github.com/zymeli/minio-put-mcp';

// ============================================================
// 命令行参数接口
// ============================================================
interface CliArgs {
  endPoint?: string;
  port?: number;
  useSSL?: boolean;
  accessKey?: string;
  secretKey?: string;
  region?: string;
  did?: string;
  sid?: string;
  fid?: string;
}

/**
 * 解析命令行参数
 * 支持: --endpoint= --port= --access-key= --secret-key= --use-ssl= --region=
 *       --did= --sid= --fid=
 */
function parseArgs(): CliArgs {
  const args = process.argv.slice(2);
  const config: CliArgs = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--endpoint=')) config.endPoint = arg.split('=')[1];
    else if (arg.startsWith('--port=')) config.port = parseInt(arg.split('=')[1], 10);
    else if (arg.startsWith('--access-key=')) config.accessKey = arg.split('=')[1];
    else if (arg.startsWith('--secret-key=')) config.secretKey = arg.split('=')[1];
    else if (arg.startsWith('--use-ssl=')) config.useSSL = arg.split('=')[1] === 'true';
    else if (arg.startsWith('--region=')) config.region = arg.split('=')[1];
    else if (arg.startsWith('--did=')) config.did = arg.split('=')[1];
    else if (arg.startsWith('--sid=')) config.sid = arg.split('=')[1];
    else if (arg.startsWith('--fid=')) config.fid = arg.split('=')[1];
  }

  return config;
}

// ============================================================
// 帮助信息
// ============================================================
function printHelp(): void {
  const help = `
MinIO PUT MCP 服务器  v1.0.0
============================
PUT-only 的 MinIO MCP 服务器 — 只上传、不查询、不删除。

用法:
  node build/index.js [参数...]

连接参数 (必填):
  --endpoint=HOST    MinIO 服务器地址
  --port=PORT        MinIO 服务器端口 (默认: 9000)
  --access-key=KEY   访问密钥
  --secret-key=KEY   秘密密钥
  --use-ssl=BOOL     是否使用 SSL (默认: false)
  --region=REGION    区域设置 (可选)

路径标识参数 (可选):
  --did=YYYY-MM-DD   日期标识，未指定时取当天日期
  --sid=32位MD5      来源机器标识，未指定时根据本机 hostname+MAC 自动生成 MD5
  --fid=UUID         文件标识，未指定时随机生成 UUID (批量模式下每个文件独立生成)

对象存储路径规则:
  <bucket>/<did>/<sid>/<fid>

可用 MCP 工具:
  put_file    上传单个本地文件
  put_files   批量上传多个本地文件
  put_stream  从 URL 源流式上传数据

返回值:
  put_file  / put_stream   → 返回单个元数据 JSON 对象
  put_files                  → 返回元数据 JSON 对象数组

  元数据 JSON 字段说明:
    schema       JSON schema 来源，AI Agent 可借此理解字段含义
    objectName   文件在存储桶内的落盘路径 (<did>/<sid>/<fid>)
    did           本次会话的日期标识
    sid           本次会话的来源机器标识
    fid           本次上传文件的唯一标识
    originalInput 用户上传时传入的原始参数
    putResult     MinIO 返回的上传结果 (etag, versionId)
    timestamp     上传完成的精确时间 (ISO 8601)
    error         上传失败时的错误信息（仅失败时存在）

  返回值即是服务器上 <did>/<sid>/<fid>.json 文件的内容，
  与存储的元数据文件完全一致。

示例:
  node build/index.js --endpoint=192.168.1.100 --port=9000 --access-key=admin --secret-key=admin123
`;
  console.error(help);
  process.exit(0);
}
// ============================================================
// 收集 hostname + 所有非零 MAC 地址，拼接后取 MD5，
// 确保跨机器全球唯一，且同一机器多次启动不变。
// ============================================================
function generateDefaultSid(): string {
  const hostname = os.hostname();
  const interfaces = os.networkInterfaces();
  const macSet = new Set<string>();

  for (const infos of Object.values(interfaces)) {
    if (infos) {
      for (const info of infos) {
        if (info.mac && info.mac !== '00:00:00:00:00:00') {
          macSet.add(info.mac);
        }
      }
    }
  }

  const raw = [hostname, ...Array.from(macSet).sort()].join('|');
  return createHash('md5').update(raw).digest('hex');
}

// ============================================================
// DID 解析：指定则校验 / 未指定则取当天日期
// ============================================================
function resolveDid(cliDid?: string): string {
  if (cliDid) {
    if (!DID_REGEX.test(cliDid)) {
      throw new Error(`--did 格式错误: "${cliDid}"，应为 yyyy-mm-dd`);
    }
    const [y, m, d] = cliDid.split('-').map(Number);
    const date = new Date(y, m - 1, d);
    if (
      date.getFullYear() !== y ||
      date.getMonth() !== m - 1 ||
      date.getDate() !== d
    ) {
      throw new Error(`--did 不是合法日期: "${cliDid}"`);
    }
    return cliDid;
  }

  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// ============================================================
// SID 解析：指定则校验 / 未指定则用机器指纹
// ============================================================
function resolveSid(cliSid?: string): string {
  if (cliSid) {
    if (!SID_REGEX.test(cliSid)) {
      throw new Error(`--sid 格式错误: "${cliSid}"，应为 32 位 MD5 hex`);
    }
    return cliSid;
  }
  return generateDefaultSid();
}

// ============================================================
// FID 解析：指定则校验 UUID / 未指定则随机生成
// ============================================================
function resolveFid(cliFid?: string): string {
  if (cliFid) {
    const result = z.string().uuid().safeParse(cliFid);
    if (!result.success) {
      throw new Error(`--fid 格式错误: "${cliFid}"，应为 UUID 格式`);
    }
    return cliFid;
  }
  return randomUUID();
}

// ============================================================
// MCP 服务器
// ============================================================
class MinIOPutMCPServer {
  private server: Server;
  private putClient: MinIOPutClient;
  private did: string;
  private sid: string;
  /** 启动时指定的 --fid（仅单文件 put_file / put_stream 使用） */
  private startupFid: string | null;
  private autoConnectConfig: Partial<CliArgs>;

  constructor() {
    this.server = new Server(
      { name: 'minio-put-mcp', version: '1.0.0' },
      { capabilities: { tools: {} } }
    );

    this.putClient = new MinIOPutClient();

    // 解析参数
    const cliArgs = parseArgs();

    // 保存连接参数
    this.autoConnectConfig = {
      endPoint: cliArgs.endPoint,
      port: cliArgs.port,
      useSSL: cliArgs.useSSL,
      accessKey: cliArgs.accessKey,
      secretKey: cliArgs.secretKey,
      region: cliArgs.region,
    };

    // 解析 / 生成三个标识
    this.did = resolveDid(cliArgs.did);
    this.sid = resolveSid(cliArgs.sid);
    this.startupFid = cliArgs.fid ? resolveFid(cliArgs.fid) : null;

    this.setupToolHandlers();
  }

  // ========================================================
  //  注册工具
  // ========================================================
  private setupToolHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'put_file',
          description:
            '上传单个本地文件到 MinIO。自动构建目标路径为 did/sid/fid，并上传元数据 JSON。返回元数据 JSON 对象 (含 did/sid/fid/originalInput/putResult/timestamp)。',
          inputSchema: {
            type: 'object',
            properties: {
              bucketName: {
                type: 'string',
                description: '目标存储桶名称',
              },
              filePath: {
                type: 'string',
                description: '本地文件路径',
              },
              metadata: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: '文件元数据（可选）',
              },
            },
            required: ['bucketName', 'filePath'],
          },
        },
        {
          name: 'put_files',
          description:
            '批量上传多个本地文件。共享同一 did/sid，每个文件独立生成 fid。返回元数据 JSON 对象数组。',
          inputSchema: {
            type: 'object',
            properties: {
              bucketName: {
                type: 'string',
                description: '目标存储桶名称',
              },
              files: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    filePath: {
                      type: 'string',
                      description: '本地文件路径',
                    },
                    metadata: {
                      type: 'object',
                      additionalProperties: { type: 'string' },
                      description: '文件元数据（可选）',
                    },
                  },
                  required: ['filePath'],
                },
                description: '文件列表',
              },
            },
            required: ['bucketName', 'files'],
          },
        },
        {
          name: 'put_stream',
          description:
            '从 URL 源流式上传数据到 MinIO。数据不落盘，适合大文件。返回元数据 JSON 对象。',
          inputSchema: {
            type: 'object',
            properties: {
              bucketName: {
                type: 'string',
                description: '目标存储桶名称',
              },
              sourceUrl: {
                type: 'string',
                description: '数据源 URL',
              },
              contentType: {
                type: 'string',
                description:
                  '内容类型（可选，如 audio/mpeg），默认自动从 HTTP 响应头推导',
              },
              metadata: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: '文件元数据（可选）',
              },
            },
            required: ['bucketName', 'sourceUrl'],
          },
        },
      ],
    }));

    // ========================================================
    //  调用路由
    // ========================================================
    this.server.setRequestHandler(
      CallToolRequestSchema,
      async (request) => {
        const { name, arguments: args } = request.params;

        try {
          switch (name) {
            case 'put_file':
              return await this.handlePutFile(
                args as Record<string, unknown>
              );
            case 'put_files':
              return await this.handlePutFiles(
                args as Record<string, unknown>
              );
            case 'put_stream':
              return await this.handlePutStream(
                args as Record<string, unknown>
              );
            default:
              throw new McpError(
                ErrorCode.MethodNotFound,
                `未知工具: ${name}`
              );
          }
        } catch (error) {
          const msg =
            error instanceof Error ? error.message : String(error);
          throw new McpError(
            ErrorCode.InternalError,
            `执行工具 ${name} 时出错: ${msg}`
          );
        }
      }
    );
  }

  // ========================================================
  //  单文件上传
  // ========================================================
  private async handlePutFile(
    rawArgs: Record<string, unknown>
  ): Promise<{ content: ToolResponseContent[] }> {
    const input = PutFileInputSchema.parse(rawArgs);
    const fid = this.startupFid || randomUUID();
    const objectName = `${this.did}/${this.sid}/${fid}`;

    // 1) 上传文件本体
    const putResult = await this.putClient.putFile(
      input.bucketName,
      objectName,
      input.filePath,
      input.metadata
    );

    // 2) 上传元数据 JSON
    const jsonObjectName = `${objectName}.json`;
    const metadata: PutMetadata = {
      schema: TOOL_SCHEMA,
      objectName,
      did: this.did,
      sid: this.sid,
      fid,
      originalInput: {
        bucketName: input.bucketName,
        filePath: input.filePath,
        metadata: input.metadata ?? {},
      },
      putResult,
      timestamp: new Date().toISOString(),
    };
    await this.putClient.putJsonMetadata(
      input.bucketName,
      jsonObjectName,
      metadata
    );

    // 返回元数据 JSON 内容
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(metadata, null, 2),
        },
      ],
    };
  }

  // ========================================================
  //  批量文件上传
  // ========================================================
  private async handlePutFiles(
    rawArgs: Record<string, unknown>
  ): Promise<{ content: ToolResponseContent[] }> {
    const input = PutFilesInputSchema.parse(rawArgs);
    const results: PutMetadata[] = [];

    for (const file of input.files) {
      const fid = randomUUID();
      const objectName = `${this.did}/${this.sid}/${fid}`;

      try {
        // 1) 上传文件本体
        const putResult = await this.putClient.putFile(
          input.bucketName,
          objectName,
          file.filePath,
          file.metadata
        );

        // 2) 上传元数据 JSON
        const jsonObjectName = `${objectName}.json`;
        const metadata: PutMetadata = {
          schema: TOOL_SCHEMA,
          objectName,
          did: this.did,
          sid: this.sid,
          fid,
          originalInput: {
            bucketName: input.bucketName,
            filePath: file.filePath,
            metadata: file.metadata ?? {},
          },
          putResult,
          timestamp: new Date().toISOString(),
        };
        await this.putClient.putJsonMetadata(
          input.bucketName,
          jsonObjectName,
          metadata
        );

        results.push(metadata);
      } catch (error) {
        const errMsg =
          error instanceof Error ? error.message : String(error);
        results.push({
          schema: TOOL_SCHEMA,
          objectName,
          did: this.did,
          sid: this.sid,
          fid,
          originalInput: {
            bucketName: input.bucketName,
            filePath: file.filePath,
            metadata: file.metadata ?? {},
          },
          putResult: { etag: '', versionId: undefined },
          timestamp: new Date().toISOString(),
          error: errMsg,
        });
      }
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(results, null, 2),
        },
      ],
    };
  }

  // ========================================================
  //  流式上传（URL → MinIO）
  // ========================================================
  private async handlePutStream(
    rawArgs: Record<string, unknown>
  ): Promise<{ content: ToolResponseContent[] }> {
    const input = PutStreamInputSchema.parse(rawArgs);
    const fid = this.startupFid || randomUUID();
    const objectName = `${this.did}/${this.sid}/${fid}`;

    // 1) 流式上传
    const putResult = await this.putClient.putStreamFromUrl(
      input.bucketName,
      objectName,
      input.sourceUrl,
      input.contentType,
      input.metadata
    );

    // 2) 上传元数据 JSON
    const jsonObjectName = `${objectName}.json`;
    const metadata: PutMetadata = {
      schema: TOOL_SCHEMA,
      objectName,
      did: this.did,
      sid: this.sid,
      fid,
      originalInput: {
        bucketName: input.bucketName,
        sourceUrl: input.sourceUrl,
        contentType: input.contentType ?? '(auto)',
        metadata: input.metadata ?? {},
      },
      putResult,
      timestamp: new Date().toISOString(),
    };
    await this.putClient.putJsonMetadata(
      input.bucketName,
      jsonObjectName,
      metadata
    );

    // 返回元数据 JSON 内容
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(metadata, null, 2),
        },
      ],
    };
  }

  // ========================================================
  //  启动服务器
  // ========================================================
  async run(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);

    // 若提供了连接参数，则自动连接 MinIO
    const conn = this.autoConnectConfig;
    if (conn.endPoint && conn.accessKey && conn.secretKey) {
      try {
        const config = MinIOConfigSchema.parse({
          endPoint: conn.endPoint,
          port: conn.port ?? 9000,
          useSSL: conn.useSSL ?? false,
          accessKey: conn.accessKey,
          secretKey: conn.secretKey,
          region: conn.region,
        });
        await this.putClient.connect(config);
        console.error(
          `[MinIO PUT MCP] 已连接到 ${config.endPoint}:${config.port}`
        );
      } catch (error) {
        console.error(
          '[MinIO PUT MCP] 自动连接失败:',
          error instanceof Error ? error.message : String(error)
        );
        console.error('[MinIO PUT MCP] 已启动（未连接）');
      }
    } else {
      console.error('[MinIO PUT MCP] 已启动（未连接）');
    }

    // 打印会话标识
    console.error(
      `[MinIO PUT MCP] 会话标识  did=${this.did}  sid=${this.sid}`
    );
    if (this.startupFid) {
      console.error(
        `[MinIO PUT MCP] 固定 fid=${this.startupFid}（仅单文件模式）`
      );
    }
  }
}

// ============================================================
// 启动入口
// ============================================================

// 检查 --help / -h
const helpFlag = process.argv.slice(2).some(a => a === '--help' || a === '-h');
if (helpFlag) {
  printHelp();
}

const server = new MinIOPutMCPServer();
server.run().catch(console.error);





