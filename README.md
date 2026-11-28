# 造物台 · 学生端

这是毕设 3D 打印工作台的学生端源码。支持选取 STL、3MF 文件并在浏览器中检查模型，查看厘米比例尺、实物尺寸对照、PLA 成品层纹以及树状和网格支撑示意。默认模型为 `cat1.stl`。

## 本地预览

解压后，在 `index.html` 所在目录启动静态服务。已安装 Python 3 时可以运行以下命令。

```sh
python -m http.server 8000 --bind 127.0.0.1
```

在浏览器打开 `http://127.0.0.1:8000/`。文件读取和 3D 预览在浏览器本地完成，无需安装前端依赖。

## 上传到 GitHub

将解压后的文件上传到仓库根目录，保留 `models/` 和 `vendor/` 的目录结构。使用 GitHub Pages 时可将仓库根目录用作静态入口。

## 连接打印服务

默认使用预览模式。需要真实估价、文件上传和订单功能时，将 `index.html` 中 `print-service` 的值改为 `same-origin`，由同一域名提供以下接口。

| 接口 | 用途 |
| --- | --- |
| `GET /api/config` | 读取分件参考尺寸和填充费 |
| `POST /api/quote` | 计算估价 |
| `GET /api/orders`、`POST /api/orders` | 查看订单和创建草稿 |
| `PUT /api/orders/{id}/files/{index}` | 上传模型 |
| `/api/orders/{id}/files/{index}/multipart` 及其子路径 | 分片上传大文件 |
| `POST /api/orders/{id}/submit` | 提交打印申请 |
| `/signin-with-chatgpt` | 登录入口 |

`vendor/` 内包含 Three.js 和 fflate 及其许可证。公开仓库前，请确认示例模型的再分发授权。
