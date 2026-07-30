import { z } from 'zod';

// ============================================================
// MinIO 连接配置
// ============================================================
export const MinIOConfigSchema = z.object({
  endPoint: z.string().describe('MinIO 服务器地址'),
  port: z.number().min(1).max(65535).describe('MinIO 服务器端口'),
  useSSL: z.boolean().default(false).describe('是否使用 SSL 连接'),
  accessKey: z.string().describe('访问密钥'),
  secretKey: z.string().describe('秘密密钥'),
  region: z.string().optional().describe('区域设置（可选）'),
});
export type MinIOConfig = z.infer<typeof MinIOConfigSchema>;

// ============================================================
// DID / SID / FID 校验
// ============================================================
export const DID_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const SID_REGEX = /^[0-9a-f]{32}$/;

// ============================================================
// put_file 输入
// ============================================================
export const PutFileInputSchema = z.object({
  bucketName: z.string().min(1).describe('目标存储桶名称'),
  filePath: z.string().min(1).describe('本地文件路径'),
  metadata: z.record(z.string()).optional().describe('文件元数据（可选）'),
});
export type PutFileInput = z.infer<typeof PutFileInputSchema>;

// ============================================================
// put_files 批量输入
// ============================================================
export const PutFilesInputSchema = z.object({
  bucketName: z.string().min(1).describe('目标存储桶名称'),
  files: z
    .array(
      z.object({
        filePath: z.string().min(1).describe('本地文件路径'),
        metadata: z.record(z.string()).optional().describe('文件元数据（可选）'),
      })
    )
    .min(1)
    .describe('文件列表'),
});
export type PutFilesInput = z.infer<typeof PutFilesInputSchema>;

// ============================================================
// put_stream 输入（从 URL 源流式上传）
// ============================================================
export const PutStreamInputSchema = z.object({
  bucketName: z.string().min(1).describe('目标存储桶名称'),
  sourceUrl: z.string().url().describe('数据源 URL（如音频/视频文件地址）'),
  contentType: z.string().optional().describe('内容类型（如 audio/mpeg）'),
  metadata: z.record(z.string()).optional().describe('文件元数据（可选）'),
});
export type PutStreamInput = z.infer<typeof PutStreamInputSchema>;

// ============================================================
// PUT 结果 & 元数据
// ============================================================
/** 单次 PUT 操作的返回结果 */
export interface PutResult {
  etag: string;
  versionId?: string;
}

/** 上传到 MinIO 的元数据 JSON 结构 */
export interface PutMetadata {
  /** JSON schema 来源，指向项目仓库，AI Agent 可借此理解字段含义 */
  schema: string;
  /** 文件在存储桶内的落盘路径，格式为 <did>/<sid>/<fid> */
  objectName: string;
  did: string;
  sid: string;
  fid: string;
  originalInput: Record<string, unknown>;
  putResult: PutResult;
  timestamp: string;
  /** 上传失败时的错误信息，成功时不存在此字段 */
  error?: string;
}

// ============================================================
// 工具返回内容
// ============================================================
export interface ToolResponseContent {
  type: 'text';
  text: string;
}
